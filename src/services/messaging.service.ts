import { conversationRepository } from '../repositories/conversation.repository'
import {
  messageRepository,
  attachGiftFromMetadata,
  attachMessageExtrasFromMetadata,
  type MessageWithDetails,
} from '../repositories/message.repository'
import { blockRepository } from '../repositories/block.repository'
import { blockService } from './block.service'
import { formatUserName, resolveDisplayPublicId } from '../utils/user-display'
import { prisma } from '../config/database'
import { followRepository } from '../repositories/follow.repository'
import { userSettingsService } from './userSettings.service'
import { followService } from './follow.service'
import { cacheService } from './cache.service'
import { auditService } from './audit.service'
import { userSearchService } from './userSearch.service'
import { redisClient } from '../config/redis'
import {
  RedisKeys,
  MSG_HOT_TTL,
  MSG_HOT_CACHE_SIZE,
  CONV_LIST_TTL,
  CONV_MEMBER_CACHE_TTL_SEC,
  TYPING_THROTTLE_TTL_SEC,
  TYPING_INDICATOR_TTL_SEC,
  RECORDING_THROTTLE_TTL_SEC,
  RECORDING_INDICATOR_TTL_SEC,
  READ_RECEIPT_DEBOUNCE_MS,
  READ_RECEIPT_PENDING_TTL_SEC,
  READ_RECEIPT_FLUSH_LOCK_TTL_SEC,
} from '../config/redis'
import { userRestrictionService } from './userRestriction.service'
import { AppError } from '../middlewares/errorHandler'
import { MediaProcessingStatus } from '@prisma/client'
import {
  publishServerFrameToConversation,
  publishServerFrameToUser,
  publishToConversation,
} from '../utils/ws-publisher'
import { enqueueMessageOutboxPublish } from '../queues/messaging.queue'
import {
  publishMessageOutboxRowInline,
  type OutboxMember,
  type OutboxSender,
} from './messaging-outbox.service'
import { buildOutboxContext } from '../utils/outbox-context'
import { findScheduledDeletionUserIds } from '../utils/scheduled-deletion'
import { enqueueMessageMediaAudioProcessing } from '../queues/message-media-audio.queue'
import { enqueueAutoReply } from '../queues/agencyAutoReply.queue'
import { prismaRead } from '../config/database'
import { rootLogger } from '../utils/rootLogger'
import type { SendMessageInput } from '../models/messaging.schemas'
import { s3Bucket } from '../config/s3'
import type {
  MediaItemInput,
  SendMessageWithOutboxResult,
} from '../repositories/message.repository'
import {
  assertMessageTypeMediaAlignment,
  prepareMediaItemsForSend,
} from './message-send-media.service'
import { giftTransactionService } from './gift-transaction.service'
import { giftRepository } from '../repositories/gift.repository'

import { presenceService } from './presence.service'

export type DmContact = {
  userId: string
  username: string
  name: string
  publicId: string
  displayPublicId: string
  avatar: string | null
  isOnline: boolean
  lastActiveAt: string | null
  lastOnlineSeconds: number | null
  lastOnlineLabel: string | null
  isLive: boolean
  liveStreamId: string | null
  isMutual: boolean
  existingConversationId: string | null
  /** True while this contact's account deletion is scheduled. */
  scheduledDeletion?: boolean
}

export type PaginatedMessages = {
  messages: MessageWithDetails[]
  nextCursor: string | null
}

export type PaginatedConversations = {
  conversations: Awaited<
    ReturnType<typeof conversationRepository.listConversationsForUser>
  >['conversations']
  nextCursor: string | null
}

/** Fresh per request (the list itself is cached): marks members whose deletion is scheduled. */
async function tagScheduledDeletionMembers(
  payload: PaginatedConversations,
): Promise<PaginatedConversations> {
  const scheduled = await findScheduledDeletionUserIds(
    payload.conversations.flatMap((c) => c.members.map((m) => m.id)),
  )
  return {
    ...payload,
    conversations: payload.conversations.map((c) => ({
      ...c,
      members: c.members.map((m) => ({ ...m, scheduledDeletion: scheduled.has(m.id) })),
    })),
  }
}

type ReadDebounceEntry = {
  timer: ReturnType<typeof setTimeout>
  userId: string
  conversationId: string
  lastReadMessageId: string
}

const readReceiptDebounce = new Map<string, ReadDebounceEntry>()
const messagingLog = rootLogger.child({ module: 'messaging' })
const USER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CanUserMessageOptions = {
  /**
   * When true, only block checks apply (TEXT_COINS / coinseller agent thread).
   * Skips allowMsgFromMutual / allowMsgFromFollowing / allowMsgFromStranger.
   */
  bypassDmPrivacy?: boolean
}

async function shouldBypassDmPrivacyForSend(params: {
  messageType: string
  senderId: string
  conversationId: string
}): Promise<boolean> {
  if (params.messageType === 'TEXT_COINS') return true

  const sender = await prismaRead.user.findUnique({
    where: { id: params.senderId },
    select: { isAgent: true },
  })
  if (!sender?.isAgent) return false

  return messageRepository.conversationHasTextCoins(params.conversationId)
}

async function maybeEnqueueAutoReply(conversationId: string, triggerSeq: bigint): Promise<void> {
  const members = await prismaRead.conversationMember.findMany({
    where: { conversationId },
    include: { user: { select: { id: true, isAgent: true } } },
  })
  const agencyMember = members.find((m) => m.user.isAgent)
  if (!agencyMember) return

  const settings = await prismaRead.agencyCoinseller.findUnique({
    where: { agencyUserId: agencyMember.userId },
    select: { autoReply: true },
  })
  if (!settings?.autoReply) return

  await enqueueAutoReply({
    conversationId,
    agencyUserId: agencyMember.userId,
    autoReplyText: settings.autoReply,
    triggerMessageSeq: Number(triggerSeq),
  })
}

function readReceiptDebounceKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`
}

/**
 * Crash-recovery sweep for read receipts whose in-process debounce timer was
 * lost (WS pod crash/OOM — no graceful shutdown ran, so
 * flushAllPendingReadReceipts never fired). Redundant with the normal
 * debounce flush: flushReadReceipt is guarded by the readReceiptFlushLock NX
 * lock, so re-flushing an already-settled receipt here is a cheap no-op.
 * Mirrors sweepStaleMessageOutbox's cursor-scan pattern.
 */
export async function sweepStaleReadReceipts(): Promise<void> {
  // Must match RedisKeys.readReceiptPending's `msg:read:pending:{userId}:{conversationId}` shape.
  const prefix = 'msg:read:pending:'
  let cursor = '0'
  do {
    const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200)
    cursor = nextCursor
    for (const key of keys) {
      const rest = key.slice(prefix.length)
      const sep = rest.indexOf(':')
      if (sep < 0) continue
      const userId = rest.slice(0, sep)
      const conversationId = rest.slice(sep + 1)
      const lastReadMessageId = await redisClient.get(key)
      if (!lastReadMessageId) continue
      await messagingService.flushReadReceipt(userId, conversationId, lastReadMessageId)
    }
  } while (cursor !== '0')
}

function mediaItemsWithServerBucket(items: MediaItemInput[]): MediaItemInput[] {
  const bucket = s3Bucket?.trim()
  if (!bucket) {
    throw new AppError(500, 'S3 bucket not configured', 'S3_NOT_CONFIGURED')
  }
  return items.map((item) => ({
    ...item,
    s3Bucket: bucket,
  }))
}

function isSendCreated(
  result: SendMessageWithOutboxResult,
): result is Extract<SendMessageWithOutboxResult, { status: 'created' }> {
  return result.status === 'created'
}

/** Deterministic idempotency key — one auto-reply per TEXT_COINS trigger seq. */
export function buildAutoReplyClientMessageId(
  conversationId: string,
  triggerMessageSeq: number,
): string {
  return `auto-reply:${conversationId}:${triggerMessageSeq}`
}

function serializeMessageForHotCache(msg: MessageWithDetails): string {
  return JSON.stringify({ ...msg, createdAt: msg.createdAt.toISOString() }, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value,
  )
}

function trimMessageHotCacheRankEnd(): number {
  return -(MSG_HOT_CACHE_SIZE + 1)
}

async function warmMessageHotCache(
  conversationId: string,
  messages: MessageWithDetails[],
): Promise<void> {
  if (messages.length === 0) return
  const msgKey = RedisKeys.convMessages(conversationId)
  const pipeline = redisClient.pipeline()
  for (const msg of messages) {
    pipeline.zadd(msgKey, Number(msg.seq), serializeMessageForHotCache(msg))
  }
  pipeline.expire(msgKey, MSG_HOT_TTL)
  pipeline.zremrangebyrank(msgKey, 0, trimMessageHotCacheRankEnd())
  await pipeline.exec()
}

function parseHotCacheMessages(raw: string[]): MessageWithDetails[] {
  const messages: MessageWithDetails[] = []
  for (let i = 0; i < raw.length; i += 2) {
    const json = raw[i]
    if (typeof json !== 'string') continue
    const parsed = JSON.parse(json) as MessageWithDetails & { createdAt: string }
    parsed.createdAt = new Date(parsed.createdAt) as any
    messages.push(attachMessageExtrasFromMetadata(parsed as MessageWithDetails))
  }
  return messages
}

async function applyNewMessageSideEffects(params: {
  conversationId: string
  msg: MessageWithDetails
  outboxId: bigint
  outboxPayload: Record<string, unknown>
  otherMemberIds: string[]
  senderId: string
  conversationType: string
  members: OutboxMember[]
  sender: OutboxSender | null
}): Promise<void> {
  const msgKey = RedisKeys.convMessages(params.conversationId)
  const pipe = redisClient.pipeline()
  pipe.zadd(msgKey, Number(params.msg.seq), serializeMessageForHotCache(params.msg))
  pipe.expire(msgKey, MSG_HOT_TTL)
  pipe.zremrangebyrank(msgKey, 0, trimMessageHotCacheRankEnd())
  for (const uid of params.otherMemberIds) {
    if (uid === params.senderId) continue
    pipe.incr(RedisKeys.unreadCount(uid, params.conversationId))
  }
  await pipe.exec()

  try {
    await publishMessageOutboxRowInline({
      outboxId: params.outboxId,
      conversationId: params.conversationId,
      payload: params.outboxPayload,
      members: params.members,
      conversationType: params.conversationType,
      sender: params.sender,
    })
  } catch (err) {
    rootLogger.warn({ err, outboxId: params.outboxId.toString() }, 'inline outbox publish failed')
    await enqueueMessageOutboxPublish(params.outboxId)
  }

  const audioJobs = params.msg.mediaItems
    .filter(
      (mi) => mi.mediaType === 'AUDIO' && mi.processingStatus === MediaProcessingStatus.ENQUEUED,
    )
    .map((mi) => enqueueMessageMediaAudioProcessing(mi.id))
  if (audioJobs.length > 0) await Promise.all(audioJobs)
}

async function clearUnreadAndConvListCache(userId: string, conversationId: string): Promise<void> {
  await redisClient.set(RedisKeys.unreadCount(userId, conversationId), '0', 'EX', 86400)
  // List payload embeds unreadCount; must bust or GET /conversations keeps stale counts for CONV_LIST_TTL.
  await cacheService.delete(RedisKeys.userConversations(userId))
}

async function markConversationReadOnView(
  userId: string,
  conversationId: string,
  messages: MessageWithDetails[],
): Promise<void> {
  await clearUnreadAndConvListCache(userId, conversationId)
  // Newest-first pages: prefer highest seq so we never advance the cursor to an older row.
  const latest = messages.reduce<MessageWithDetails | undefined>((best, msg) => {
    if (!msg?.id) return best
    if (!best) return msg
    return Number(msg.seq) > Number(best.seq) ? msg : best
  }, undefined)
  if (!latest?.id) return
  try {
    const updated = await messageRepository.updateReadCursor(conversationId, userId, latest.id)
    if (updated) {
      await publishServerFrameToConversation(conversationId, {
        t: 'READ',
        conversationId,
        userId,
        lastReadMessageId: latest.id,
      })
    }
  } catch (err) {
    messagingLog.warn({ err, conversationId, userId }, 'markConversationReadOnView failed')
  }
}

export const messagingService = {
  async canUserMessage(
    senderId: string,
    recipientId: string,
    options?: CanUserMessageOptions,
  ): Promise<void> {
    // Admin-timed messaging ban — global or targeted to specific recipients.
    await userRestrictionService.assertMessagingAllowed(senderId, recipientId)

    if (await blockRepository.isBlocked(recipientId, senderId)) {
      // Evict any cached permission — block state wins regardless of TTL
      await redisClient.del(RedisKeys.allowedMessaging(recipientId, senderId)).catch(() => {})
      throw new AppError(403, 'User has blocked you', 'USER_BLOCKED')
    }
    if (await blockRepository.isBlocked(senderId, recipientId)) {
      throw new AppError(403, 'You have blocked this user', 'YOU_ARE_BLOCKED')
    }
    if (options?.bypassDmPrivacy) return

    const settings = await userSettingsService.getOrCreateSettings(recipientId)
    const allowAny =
      settings.allowMsgFromMutual || settings.allowMsgFromFollowing || settings.allowMsgFromStranger
    if (!allowAny) {
      throw new AppError(403, 'Messaging not allowed', 'MESSAGING_NOT_ALLOWED')
    }
    if (settings.allowMsgFromStranger) return

    const allowedCacheKey = RedisKeys.allowedMessaging(recipientId, senderId)
    const cachedAllowed = await redisClient.get(allowedCacheKey)
    if (cachedAllowed === '1') return

    // O(1) targeted existence checks — replaces fetching up to 500 IDs per call.
    // recipientFollowsSender: recipient follows sender → qualifies for allowMsgFromFollowing.
    // senderFollowsRecipient: both follow each other → qualifies for allowMsgFromMutual.
    const [recipientFollowsSender, senderFollowsRecipient] = await Promise.all([
      followRepository.existsFollow(recipientId, senderId),
      followRepository.existsFollow(senderId, recipientId),
    ])
    const isMutual = recipientFollowsSender && senderFollowsRecipient

    if (settings.allowMsgFromFollowing && recipientFollowsSender) {
      await redisClient.set(allowedCacheKey, '1', 'EX', 60)
      return
    }
    if (settings.allowMsgFromMutual && isMutual) {
      await redisClient.set(allowedCacheKey, '1', 'EX', 60)
      return
    }
    throw new AppError(403, 'Messaging not allowed', 'MESSAGING_NOT_ALLOWED')
  },

  async getOrCreateDirectConversation(
    initiatorId: string,
    recipientPublicId: string,
  ): Promise<{
    conversation: Awaited<ReturnType<typeof conversationRepository.createConversation>>
    isNew: boolean
  }> {
    const { prisma } = await import('../config/database')
    // Shipped app builds send the recipient's user UUID here when a live-room user
    // card never got a public id. Resolve it to the public id so every check below
    // (search, block, privacy, self) runs exactly as for a numeric id.
    let recipientRef = recipientPublicId
    if (USER_UUID_RE.test(recipientPublicId.trim())) {
      const byId = await prisma.user.findUnique({
        where: { id: recipientPublicId.trim() },
        select: { publicId: true },
      })
      if (!byId) throw new AppError(404, 'User not found', 'NOT_FOUND')
      recipientRef = String(byId.publicId)
    }
    const recipient = await userSearchService.searchByPublicId(recipientRef, initiatorId)
    if (!recipient) {
      throw new AppError(404, 'User not found', 'NOT_FOUND')
    }
    const recipientId = recipient.userId
    if (initiatorId === recipientId) {
      throw new AppError(400, 'Cannot create a conversation with yourself', 'CANNOT_MESSAGE_SELF')
    }
    await this.canUserMessage(initiatorId, recipientId, {
      bypassDmPrivacy: recipient.isAgency,
    })

    const { makeDirectPairKey } = await import('../utils/direct-pair-key')
    const { isUniqueViolation } = await import('../utils/txRetry')
    const pairKey = makeDirectPairKey(initiatorId, recipientId)

    const loadForUser = async (conversationId: string) => {
      const withMembers = await conversationRepository.findConversationById(
        conversationId,
        initiatorId,
      )
      if (!withMembers) throw new AppError(403, 'Forbidden', 'FORBIDDEN')
      return withMembers as Awaited<ReturnType<typeof conversationRepository.createConversation>>
    }

    try {
      return await prisma.$transaction(
        async (tx) => {
          await conversationRepository.lockDirectPair(tx, pairKey)

          const existing = await tx.conversation.findUnique({
            where: { directPairKey: pairKey },
            include: {
              members: { select: { userId: true, isDeleted: true } },
            },
          })

          let convId: string | null = existing?.id ?? null
          if (!convId) {
            const fallback = await conversationRepository.findDirectConversationIncludingDeleted(
              initiatorId,
              recipientId,
            )
            convId = fallback?.id ?? null
            // Attach pair key to legacy unkeyed thread when safe
            if (fallback && !fallback.directPairKey) {
              try {
                await tx.conversation.update({
                  where: { id: fallback.id },
                  data: { directPairKey: pairKey },
                })
              } catch (e) {
                if (!isUniqueViolation(e)) throw e
              }
            }
          }

          if (convId) {
            await tx.conversationMember.updateMany({
              where: { conversationId: convId, userId: initiatorId, isDeleted: true },
              data: { isDeleted: false },
            })
            // Load through primary so we see membership updates in this tx.
            const withMembers = await tx.conversation.findUnique({
              where: { id: convId },
              include: {
                members: {
                  include: {
                    user: {
                      select: {
                        id: true,
                        username: true,
                        firstName: true,
                        lastName: true,
                        publicId: true,
                        defaultPublicId: true,
                        currentVipPublicId: true,
                        avatarUrl: true,
                      },
                    },
                  },
                },
              },
            })
            if (!withMembers?.members.some((m) => m.userId === initiatorId && !m.isDeleted)) {
              throw new AppError(403, 'Forbidden', 'FORBIDDEN')
            }
            await cacheService.delete(RedisKeys.userConversations(initiatorId))
            const conversation = {
              ...withMembers,
              members: withMembers.members.map((m) => ({
                ...m,
                user: { ...m.user, name: formatUserName(m.user) },
              })),
            }
            return {
              conversation: conversation as Awaited<
                ReturnType<typeof conversationRepository.createConversation>
              >,
              isNew: false,
            }
          }

          const conversation = await conversationRepository.createConversation({
            type: 'DIRECT',
            memberIds: [initiatorId, recipientId],
            directPairKey: pairKey,
            tx,
          })
          await cacheService.delete(RedisKeys.userConversations(initiatorId))
          await cacheService.delete(RedisKeys.userConversations(recipientId))
          return { conversation, isNew: true }
        },
        { timeout: 15_000 },
      )
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await conversationRepository.findDirectConversationIncludingDeleted(
          initiatorId,
          recipientId,
        )
        if (again) {
          await conversationRepository.reactivateMember(again.id, initiatorId)
          await cacheService.delete(RedisKeys.userConversations(initiatorId))
          return { conversation: await loadForUser(again.id), isNew: false }
        }
      }
      throw e
    }
  },

  async sendMessage(
    senderId: string,
    conversationId: string,
    input: SendMessageInput,
  ): Promise<MessageWithDetails> {
    // Unfiltered fetch (no userId arg) so a sender who previously cleared this chat
    // (`isDeleted=true`) isn't treated as a non-member — clearing history shouldn't
    // permanently lock the conversation; sending resumes it (see reactivateConversationMembers below).
    const conv = await conversationRepository.findConversationById(conversationId)
    if (!conv || !conv.members.some((m) => m.userId === senderId)) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    const otherMemberIds = conv.members.filter((m) => m.userId !== senderId).map((m) => m.userId)
    const bypassDmPrivacy = await shouldBypassDmPrivacyForSend({
      messageType: input.type,
      senderId,
      conversationId,
    })
    await Promise.all(
      otherMemberIds.map((otherId) => this.canUserMessage(senderId, otherId, { bypassDmPrivacy })),
    )
    if (input.replyToId) {
      const replyTo = await messageRepository.findMessageById(input.replyToId)
      if (!replyTo || replyTo.conversationId !== conversationId) {
        throw new AppError(400, 'Invalid reply target', 'INVALID_REPLY')
      }
    }
    assertMessageTypeMediaAlignment(input.type as any, input.mediaItems)

    if (input.type === 'GIFT') {
      return this.sendGiftMessage(senderId, conversationId, conv, otherMemberIds, input)
    }

    let mediaItemsPrepared: MediaItemInput[] | undefined
    if (input.mediaItems && input.mediaItems.length > 0) {
      mediaItemsPrepared = await prepareMediaItemsForSend({
        senderId,
        conversationId,
        messageType: input.type as any,
        items: input.mediaItems,
      })
      mediaItemsPrepared = mediaItemsWithServerBucket(mediaItemsPrepared)
    }

    const result = await messageRepository.sendMessageWithOutbox({
      conversationId,
      senderId,
      clientMessageId: input.clientMessageId,
      type: input.type as any,
      content: input.content,
      replyToId: input.replyToId,
      mediaItems: mediaItemsPrepared,
    })
    const msg = result.message

    if (isSendCreated(result)) {
      await conversationRepository.reactivateConversationMembers(conversationId)
    }

    await Promise.all(
      conv.members.map((m: { userId: string }) =>
        cacheService.delete(RedisKeys.userConversations(m.userId)),
      ),
    )

    if (isSendCreated(result)) {
      await applyNewMessageSideEffects({
        conversationId,
        msg,
        outboxId: result.outboxId,
        outboxPayload: result.outboxPayload,
        otherMemberIds,
        senderId,
        ...buildOutboxContext(conv, senderId),
      })
    }

    // Auto-reply on every TEXT_COINS send attempt (including idempotent retries with
    // status `duplicate`) so a retried clientMessageId still triggers the worker.
    if (input.type === 'TEXT_COINS') {
      setImmediate(() => {
        void maybeEnqueueAutoReply(conversationId, msg.seq).catch((err) => {
          messagingLog.warn({ err, conversationId }, 'TEXT_COINS auto-reply enqueue failed')
        })
      })
    }

    return msg
  },

  /**
   * Gift-first then message: standard gift wallet flow (coins/points/commission), then
   * a GIFT message with a durable display snapshot in metadata (+ top-level `gift` on DTO).
   */
  async sendGiftMessage(
    senderId: string,
    conversationId: string,
    conv: Awaited<ReturnType<typeof conversationRepository.findConversationById>>,
    otherMemberIds: string[],
    input: SendMessageInput,
  ): Promise<MessageWithDetails> {
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    if (conv.type !== 'DIRECT') {
      throw new AppError(
        403,
        'Gifts can only be sent in direct conversations',
        'NOT_DIRECT_CONVERSATION',
      )
    }
    if (otherMemberIds.length !== 1 || !otherMemberIds[0]) {
      throw new AppError(400, 'Gift messages require exactly one recipient', 'INVALID_REQUEST')
    }
    const receiverUserId = otherMemberIds[0]
    const giftId = input.giftId
    if (!giftId) {
      throw new AppError(400, 'giftId is required for GIFT messages', 'INVALID_REQUEST')
    }

    const gift = await giftRepository.findById(giftId)
    if (!gift || !gift.isActive) {
      throw new AppError(404, 'Gift not found', 'NOT_FOUND')
    }

    // UI multiplier pills (1/10/50/100) → quantity; `multiplier` is an accepted alias.
    const quantity = input.quantity ?? input.multiplier ?? 1

    const giftResult = (await giftTransactionService.sendGift({
      senderUserId: senderId,
      receiverUserId,
      giftId,
      context: 'direct',
      quantity,
      idempotencyKey: `gift-msg:${input.clientMessageId}`,
    })) as {
      transactionId: string
      giftName: string
      quantity: number
      unitCoinCost: number
      coinCost: number
      pointsAwarded: number
      senderCoinsRemaining: number
      galleryUpdated: boolean
      galleryNowFull: boolean
    }

    const giftSnapshot = {
      giftId: gift.id,
      giftTransactionId: giftResult.transactionId,
      name: gift.name,
      code: gift.code,
      // Chat renders the gift as a small bubble thumbnail. This snapshot is frozen onto
      // the message row, so messages sent before the backfill keep the original URL.
      displayImageUrl: gift.thumbnailUrl ?? gift.displayImageUrl,
      fullImageUrl: gift.displayImageUrl,
      effectUrl: gift.effectUrl,
      vapUrl: gift.vapUrl,
      isVap: Boolean(gift.vapUrl),
      quantity: giftResult.quantity,
      unitCoinCost: giftResult.unitCoinCost,
      coinCost: giftResult.coinCost,
      pointsAwarded: giftResult.pointsAwarded,
      vipOnly: gift.vipOnly,
    }

    const result = await messageRepository.sendMessageWithOutbox({
      conversationId,
      senderId,
      clientMessageId: input.clientMessageId,
      type: 'GIFT',
      content: input.content?.trim() || undefined,
      replyToId: input.replyToId,
      metadata: giftSnapshot,
    })
    const msg = attachGiftFromMetadata(result.message)

    if (isSendCreated(result)) {
      await conversationRepository.reactivateConversationMembers(conversationId)
    }

    await Promise.all(
      conv.members.map((m: { userId: string }) =>
        cacheService.delete(RedisKeys.userConversations(m.userId)),
      ),
    )

    if (isSendCreated(result)) {
      await applyNewMessageSideEffects({
        conversationId,
        msg,
        outboxId: result.outboxId,
        outboxPayload: result.outboxPayload,
        otherMemberIds,
        senderId,
        ...buildOutboxContext(conv, senderId),
      })
    }

    return msg
  },

  async sendAutoReply(params: {
    conversationId: string
    senderUserId: string
    content: string
    clientMessageId: string
  }): Promise<void> {
    const { conversationId, senderUserId, content, clientMessageId } = params

    const member = await prismaRead.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: senderUserId } },
    })
    if (!member) {
      messagingLog.warn({ conversationId, senderUserId }, 'auto-reply aborted: sender not a member')
      return
    }

    const conv = await conversationRepository.findConversationById(conversationId, senderUserId)
    if (!conv) return

    const otherMemberIds = conv.members
      .filter((m) => m.userId !== senderUserId)
      .map((m) => m.userId)

    const result = await messageRepository.sendMessageWithOutbox({
      conversationId,
      senderId: senderUserId,
      type: 'TEXT',
      content,
      clientMessageId,
      mediaItems: [],
      isAutoReply: true,
    })

    if (!isSendCreated(result)) return

    await Promise.all(
      conv.members.map((m: { userId: string }) =>
        cacheService.delete(RedisKeys.userConversations(m.userId)),
      ),
    )

    await applyNewMessageSideEffects({
      conversationId,
      msg: result.message,
      outboxId: result.outboxId,
      outboxPayload: result.outboxPayload,
      otherMemberIds,
      senderId: senderUserId,
      ...buildOutboxContext(conv, senderUserId),
    })
  },

  async listMessages(
    userId: string,
    conversationId: string,
    cursor?: string,
    limit = 30,
  ): Promise<PaginatedMessages> {
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    const selfMember = conv.members.find((m) => m.userId === userId)
    const historyClearedAfter = selfMember?.deletedAt ?? null

    if (!cursor && !historyClearedAfter) {
      const raw = await redisClient.zrevrange(
        RedisKeys.convMessages(conversationId),
        0,
        limit - 1,
        'WITHSCORES',
      )
      const cachedCount = raw.length / 2
      if (cachedCount >= limit) {
        const messages = parseHotCacheMessages(raw)
        const nextCursor =
          messages.length > 0
            ? ((messages[messages.length - 1]?.createdAt as Date)?.toISOString() ?? null)
            : null
        await markConversationReadOnView(userId, conversationId, messages)
        return { messages, nextCursor }
      }
    }

    const warmLimit = !cursor && !historyClearedAfter ? Math.max(limit, MSG_HOT_CACHE_SIZE) : limit
    const result = await messageRepository.listMessages(conversationId, userId, cursor, warmLimit)

    if (!cursor && !historyClearedAfter && result.messages.length > 0) {
      await warmMessageHotCache(conversationId, result.messages)
    }

    if (!cursor && !historyClearedAfter && result.messages.length > limit) {
      const page = result.messages.slice(0, limit)
      const hasMore = result.messages.length > limit || result.nextCursor !== null
      await markConversationReadOnView(userId, conversationId, page)
      return {
        messages: page,
        nextCursor: hasMore
          ? ((page[page.length - 1]?.createdAt as Date)?.toISOString() ?? null)
          : null,
      }
    }

    // Only mark-read on the latest page (no cursor). Cursor pages are older history and must
    // not zero Redis unread / regress the read cursor via a non-latest messages[0].
    if (!cursor) {
      await markConversationReadOnView(userId, conversationId, result.messages)
    }
    return result
  },

  async listConversations(
    userId: string,
    cursor?: string,
    limit = 20,
  ): Promise<PaginatedConversations> {
    if (!cursor) {
      const cached = await redisClient.get(RedisKeys.userConversations(userId))
      if (cached) {
        return tagScheduledDeletionMembers(JSON.parse(cached) as PaginatedConversations)
      }
    }
    const result = await conversationRepository.listConversationsForUser(userId, cursor, limit)
    const unreadKeys = result.conversations.map((c) => RedisKeys.unreadCount(userId, c.id))
    const unreadValues = unreadKeys.length ? await redisClient.mget(...unreadKeys) : []
    type ConvPreview = (typeof result.conversations)[number]
    const unreadCounts = new Map(
      result.conversations.map((c: ConvPreview, i: number) => [
        c.id,
        unreadValues[i] ? parseInt(String(unreadValues[i]), 10) : null,
      ]),
    )
    const missing = result.conversations.filter((conv) => {
      const cached = unreadCounts.get(conv.id)
      return cached === null || cached === undefined
    })
    if (missing.length > 0) {
      const counts = await Promise.all(
        missing.map((conv) => messageRepository.getUnreadCount(conv.id, userId)),
      )
      const backfill = redisClient.pipeline()
      missing.forEach((conv, i) => {
        const count = counts[i] ?? 0
        unreadCounts.set(conv.id, count)
        backfill.set(RedisKeys.unreadCount(userId, conv.id), String(count), 'EX', 86400)
      })
      await backfill.exec()
    }
    const withUnread = result.conversations.map((c: ConvPreview) => ({
      ...c,
      unreadCount: unreadCounts.get(c.id) ?? 0,
    }))
    const payload: PaginatedConversations = {
      conversations: withUnread as any,
      nextCursor: result.nextCursor,
    }
    if (!cursor) {
      await redisClient.set(
        RedisKeys.userConversations(userId),
        JSON.stringify(payload),
        'EX',
        CONV_LIST_TTL,
      )
    }
    return tagScheduledDeletionMembers(payload)
  },

  async clearChatHistory(userId: string, conversationId: string): Promise<void> {
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    if (conv.type !== 'DIRECT') {
      throw new AppError(403, 'Only direct conversations can be cleared', 'NOT_DIRECT_CONVERSATION')
    }
    await conversationRepository.markConversationDeleted(conversationId, userId)
    await cacheService.delete(RedisKeys.userConversations(userId))
    await redisClient.del(RedisKeys.convMessages(conversationId))
    await auditService.log({
      actionType: 'CLEAR_CHAT',
      actionStatus: 'success',
      userId,
      actionDetails: { conversationId },
    })
  },

  async muteConversation(
    userId: string,
    conversationId: string,
    mutedUntil?: string | null,
  ): Promise<void> {
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    const isMuted = mutedUntil !== null
    await conversationRepository.updateMuteStatus(
      conversationId,
      userId,
      isMuted,
      mutedUntil ? new Date(mutedUntil) : null,
    )
    await publishToConversation(conversationId, {
      type: 'CONV_MUTED',
      conversationId,
      userId,
      mutedUntil: mutedUntil ?? null,
    })
  },

  async markAllRead(userId: string): Promise<{ updatedCount: number }> {
    const updates = await conversationRepository.markAllConversationsRead(userId)
    for (const { conversationId, lastReadMessageId } of updates) {
      await redisClient.set(RedisKeys.unreadCount(userId, conversationId), '0', 'EX', 86400)
      await publishServerFrameToConversation(conversationId, {
        t: 'READ',
        conversationId,
        userId,
        lastReadMessageId,
      })
    }
    if (updates.length > 0) {
      await cacheService.delete(RedisKeys.userConversations(userId))
    }
    return { updatedCount: updates.length }
  },

  async clearAllChatHistory(userId: string): Promise<{ clearedCount: number }> {
    const conversationIds = await conversationRepository.markAllConversationsDeleted(userId)
    await cacheService.delete(RedisKeys.userConversations(userId))
    for (const conversationId of conversationIds) {
      await redisClient.del(RedisKeys.convMessages(conversationId))
    }
    await auditService.log({
      actionType: 'CLEAR_ALL_CHATS',
      actionStatus: 'success',
      userId,
      actionDetails: { conversationCount: conversationIds.length },
    })
    return { clearedCount: conversationIds.length }
  },

  async deleteConversationsBulk(
    userId: string,
    conversationIds: string[],
  ): Promise<{ deletedCount: number }> {
    const deletedIds = await conversationRepository.markConversationsDeletedBulk(
      userId,
      conversationIds,
    )
    await cacheService.delete(RedisKeys.userConversations(userId))
    for (const conversationId of deletedIds) {
      await redisClient.del(RedisKeys.convMessages(conversationId))
    }
    await auditService.log({
      actionType: 'BULK_DELETE_CONVERSATIONS',
      actionStatus: 'success',
      userId,
      actionDetails: { conversationIds: deletedIds },
    })
    return { deletedCount: deletedIds.length }
  },

  async getPeerSettings(
    userId: string,
    conversationId: string,
  ): Promise<{
    peerPublicId: string
    isMuted: boolean
    mutedUntil: string | null
    notifyOnLive: boolean
    isBlocked: boolean
  }> {
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    const selfMember = conv.members.find((m) => m.userId === userId)
    const peerMember = conv.members.find((m) => m.userId !== userId)
    if (!selfMember || !peerMember) {
      throw new AppError(404, 'Peer not found', 'NOT_FOUND')
    }
    const peerPublicId = resolveDisplayPublicId(peerMember.user)

    const [reminder, block] = await Promise.all([
      prisma.broadcastReminder.findUnique({
        where: { userId_creatorId: { userId, creatorId: peerMember.userId } },
        select: { notifyOnLive: true },
      }),
      blockService.checkBlock(userId, peerPublicId),
    ])

    return {
      peerPublicId,
      isMuted: selfMember.isMuted,
      mutedUntil: selfMember.mutedUntil ? selfMember.mutedUntil.toISOString() : null,
      notifyOnLive: reminder?.notifyOnLive ?? false,
      isBlocked: block.isBlocked,
    }
  },

  async clearMessagesOnly(userId: string, conversationId: string): Promise<void> {
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) {
      throw new AppError(403, 'Not a member', 'FORBIDDEN')
    }
    if (conv.type !== 'DIRECT') {
      throw new AppError(403, 'Only direct conversations can be cleared', 'NOT_DIRECT_CONVERSATION')
    }
    await conversationRepository.clearMessagesKeepConversation(conversationId, userId)
    await cacheService.delete(RedisKeys.userConversations(userId))
    await redisClient.del(RedisKeys.convMessages(conversationId))
    await auditService.log({
      actionType: 'CLEAR_MESSAGES_KEEP_CONVERSATION',
      actionStatus: 'success',
      userId,
      actionDetails: { conversationId },
    })
  },

  async searchMessages(
    userId: string,
    query: string,
    opts: { limit: number; cursor?: string },
  ): Promise<{
    results: Array<{
      messageId: string
      conversationId: string
      senderId: string
      type: string
      content: string | null
      createdAt: string
    }>
    nextCursor: string | null
  }> {
    const trimmed = query.trim()
    if (!trimmed) return { results: [], nextCursor: null }
    const rows = await messageRepository.searchMessages(userId, trimmed, opts)
    const hasMore = rows.length > opts.limit
    const page = hasMore ? rows.slice(0, opts.limit) : rows
    const last = page[page.length - 1]
    const nextCursor = hasMore && last ? last.createdAt.toISOString() : null
    return {
      results: page.map((r) => ({
        messageId: r.id,
        conversationId: r.conversationId,
        senderId: r.senderId,
        type: r.type,
        content: r.content,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor,
    }
  },

  async addReaction(userId: string, messageId: string, emoji: string): Promise<void> {
    const msg = await messageRepository.findMessageById(messageId)
    if (!msg) {
      throw new AppError(404, 'Message not found', 'NOT_FOUND')
    }
    await messageRepository.upsertReaction(messageId, userId, emoji)
    await cacheService.delete(RedisKeys.convMessages(msg.conversationId))
    await publishToConversation(msg.conversationId, {
      type: 'REACTION_ADDED',
      conversationId: msg.conversationId,
      messageId,
      userId,
      emoji,
    })
  },

  async removeReaction(userId: string, messageId: string, emoji: string): Promise<void> {
    const msg = await messageRepository.findMessageById(messageId)
    if (!msg) {
      throw new AppError(404, 'Message not found', 'NOT_FOUND')
    }
    await messageRepository.removeReaction(messageId, userId, emoji)
    await cacheService.delete(RedisKeys.convMessages(msg.conversationId))
    await publishToConversation(msg.conversationId, {
      type: 'REACTION_REMOVED',
      conversationId: msg.conversationId,
      messageId,
      userId,
      emoji,
    })
  },

  async deleteMessage(userId: string, messageId: string): Promise<void> {
    const msg = await messageRepository.softDeleteMessage(messageId, userId)
    await cacheService.delete(RedisKeys.convMessages(msg.conversationId))
    await redisClient.del(RedisKeys.convMessages(msg.conversationId))

    const deletedFrame = {
      t: 'MESSAGE_DELETED' as const,
      conversationId: msg.conversationId,
      messageId,
      seq: 0,
    }

    // Joined thread watchers (msg:conv:{id})
    await publishServerFrameToConversation(msg.conversationId, deletedFrame)

    // Conversation-list / inbox viewers (msg:user:{id}) — same frame so Flutter can
    // clear a deleted latest-message preview without JOINing the thread.
    // Joined users may receive the frame twice; clients should dedupe by messageId.
    const members = await prisma.conversationMember.findMany({
      where: { conversationId: msg.conversationId, isDeleted: false },
      select: { userId: true },
    })
    await Promise.all([
      ...members.map((m) => publishServerFrameToUser(m.userId, deletedFrame)),
      ...members.map((m) => cacheService.delete(RedisKeys.userConversations(m.userId))),
    ])
  },

  async editMessage(
    userId: string,
    messageId: string,
    content: string,
  ): Promise<{ id: string; content: string | null; editedAt: string }> {
    const msg = await messageRepository.editMessage(messageId, userId, content)
    await cacheService.delete(RedisKeys.convMessages(msg.conversationId))
    await redisClient.del(RedisKeys.convMessages(msg.conversationId))
    const editedAt = msg.editedAt!.toISOString()
    await publishToConversation(msg.conversationId, {
      type: 'MESSAGE_EDITED',
      conversationId: msg.conversationId,
      messageId,
      content: msg.content ?? '',
      editedAt,
    })
    return { id: msg.id, content: msg.content, editedAt }
  },

  async getDmContacts(userId: string): Promise<DmContact[]> {
    const cacheKey = `dm-contacts:${userId}`
    const cached = await redisClient.get(cacheKey)
    if (cached) {
      const parsed = JSON.parse(cached) as DmContact[]
      const presenceMap = await presenceService.getPublicPresenceForUsers(
        userId,
        parsed.map((c) => c.userId),
      )
      return parsed.map((c) => {
        const presence = presenceMap.get(c.userId)
        return {
          ...c,
          isOnline: presence?.isOnline ?? false,
          lastActiveAt: presence?.lastActiveAt ?? null,
          lastOnlineSeconds: presence?.lastOnlineSeconds ?? null,
          lastOnlineLabel: presence?.lastOnlineLabel ?? null,
          isLive: presence?.isLive ?? false,
          liveStreamId: presence?.liveStreamId ?? null,
        }
      })
    }
    const { items: friends } = await followService.getFriends(userId, userId, null, 40)
    let contactIds = friends.map((c: { userId: string }) => c.userId)
    let following: {
      userId: string
      username: string
      name?: string
      displayName: string
      publicId: string
      displayPublicId: string
      avatarUrl: string | null
      scheduledDeletion?: boolean
    }[] = []
    if (contactIds.length < 40) {
      const res = await followService.getFollowing(userId, userId, null, 40)
      following = res.items.map((c) => ({
        userId: c.userId,
        username: c.username,
        name: c.name,
        displayName: c.displayName,
        publicId: c.publicId,
        displayPublicId: c.displayPublicId,
        avatarUrl: c.avatarUrl,
        scheduledDeletion: c.scheduledDeletion,
      }))
      const set = new Set(contactIds)
      for (const c of following as Array<{ userId: string }>) {
        if (set.size >= 40) break
        set.add(c.userId)
      }
      contactIds = Array.from(set).slice(0, 40)
    }
    const [existingConvIds, presenceMap] = await Promise.all([
      conversationRepository.findDirectConversationIdsWith(userId, contactIds),
      presenceService.getPublicPresenceForUsers(userId, contactIds),
    ])
    const result: DmContact[] = contactIds.map((id: string) => {
      const friendCard = friends.find((f: { userId: string }) => f.userId === id)
      const followCard = following.find((f: { userId: string }) => f.userId === id)
      const card = friendCard ?? followCard
      const presence = presenceMap.get(id)
      return {
        userId: id,
        username: card?.username ?? '',
        name: card?.name ?? card?.displayName ?? '',
        publicId: card?.publicId ?? '',
        displayPublicId: card?.displayPublicId ?? card?.publicId ?? '',
        avatar: card?.avatarUrl ?? null,
        isOnline: presence?.isOnline ?? false,
        lastActiveAt: presence?.lastActiveAt ?? null,
        lastOnlineSeconds: presence?.lastOnlineSeconds ?? null,
        lastOnlineLabel: presence?.lastOnlineLabel ?? null,
        isLive: presence?.isLive ?? false,
        liveStreamId: presence?.liveStreamId ?? null,
        isMutual: !!friendCard,
        existingConversationId: existingConvIds.get(id) ?? null,
        scheduledDeletion: card?.scheduledDeletion ?? false,
      }
    })
    await redisClient.set(cacheKey, JSON.stringify(result), 'EX', 60)
    return result
  },

  /** After JOIN verified — warms conv membership cache for typing (60s). */
  async touchConvMemberCache(userId: string, conversationId: string): Promise<void> {
    await redisClient.set(
      RedisKeys.convMember(conversationId, userId),
      '1',
      'EX',
      CONV_MEMBER_CACHE_TTL_SEC,
    )
  },

  async ensureConvMemberForTyping(userId: string, conversationId: string): Promise<boolean> {
    const key = RedisKeys.convMember(conversationId, userId)
    const hit = await redisClient.get(key)
    if (hit === '1') return true
    const conv = await conversationRepository.findConversationById(conversationId, userId)
    if (!conv) return false
    await redisClient.set(key, '1', 'EX', CONV_MEMBER_CACHE_TTL_SEC)
    return true
  },

  async handleTypingFrame(
    userId: string,
    conversationId: string,
    isTyping: boolean,
  ): Promise<void> {
    const ok = await this.ensureConvMemberForTyping(userId, conversationId)
    if (!ok) return

    const throttleKey = RedisKeys.typingThrottle(conversationId, userId)
    const firstInWindow = await redisClient.set(
      throttleKey,
      '1',
      'EX',
      TYPING_THROTTLE_TTL_SEC,
      'NX',
    )
    if (firstInWindow === null) return

    if (isTyping) {
      await redisClient.set(
        RedisKeys.userTyping(conversationId, userId),
        '1',
        'EX',
        TYPING_INDICATOR_TTL_SEC,
      )
    } else {
      await redisClient.del(RedisKeys.userTyping(conversationId, userId))
    }

    await publishServerFrameToConversation(conversationId, {
      t: 'TYPING',
      conversationId,
      userId,
      isTyping,
    })
  },

  async handleRecordingFrame(
    userId: string,
    conversationId: string,
    isRecording: boolean,
  ): Promise<void> {
    const ok = await this.ensureConvMemberForTyping(userId, conversationId)
    if (!ok) return

    const throttleKey = RedisKeys.recordingThrottle(conversationId, userId)
    const firstInWindow = await redisClient.set(
      throttleKey,
      '1',
      'EX',
      RECORDING_THROTTLE_TTL_SEC,
      'NX',
    )
    if (firstInWindow === null) return

    if (isRecording) {
      await redisClient.set(
        RedisKeys.userRecording(conversationId, userId),
        '1',
        'EX',
        RECORDING_INDICATOR_TTL_SEC,
      )
    } else {
      await redisClient.del(RedisKeys.userRecording(conversationId, userId))
    }

    await publishServerFrameToConversation(conversationId, {
      t: 'RECORDING',
      conversationId,
      userId,
      isRecording,
    })
  },

  scheduleReadReceipt(userId: string, conversationId: string, lastReadMessageId: string): void {
    const key = readReceiptDebounceKey(userId, conversationId)
    void redisClient
      .set(
        RedisKeys.readReceiptPending(userId, conversationId),
        lastReadMessageId,
        'EX',
        READ_RECEIPT_PENDING_TTL_SEC,
      )
      .catch(() => undefined)
    const existing = readReceiptDebounce.get(key)
    if (existing) {
      clearTimeout(existing.timer)
    }
    const timer = setTimeout(() => {
      const pending = readReceiptDebounce.get(key)
      readReceiptDebounce.delete(key)
      if (!pending) return
      void messagingService.flushReadReceipt(userId, conversationId, pending.lastReadMessageId)
    }, READ_RECEIPT_DEBOUNCE_MS)
    readReceiptDebounce.set(key, { timer, userId, conversationId, lastReadMessageId })
  },

  /**
   * Flush every pending read-receipt debounce timer immediately. Called on
   * graceful process shutdown (ws-server.ts) — the debounce timer only lives
   * in the WS process, so without this a rolling deploy mid-debounce silently
   * drops the receipt for up to READ_RECEIPT_DEBOUNCE_MS. Safe to call
   * redundantly with the sweep job (see sweepStaleReadReceipts): both funnel
   * through flushReadReceipt, which is guarded by the readReceiptFlushLock NX
   * lock.
   */
  async flushAllPendingReadReceipts(): Promise<void> {
    const entries = Array.from(readReceiptDebounce.values())
    readReceiptDebounce.clear()
    await Promise.all(
      entries.map((entry) => {
        clearTimeout(entry.timer)
        return messagingService.flushReadReceipt(
          entry.userId,
          entry.conversationId,
          entry.lastReadMessageId,
        )
      }),
    )
  },

  async flushReadReceipt(
    userId: string,
    conversationId: string,
    lastReadMessageId: string,
  ): Promise<void> {
    try {
      let cursor = lastReadMessageId
      try {
        const fromRedis = await redisClient.get(
          RedisKeys.readReceiptPending(userId, conversationId),
        )
        if (fromRedis) cursor = fromRedis
        const acquired = await redisClient.set(
          RedisKeys.readReceiptFlushLock(userId, conversationId),
          '1',
          'EX',
          READ_RECEIPT_FLUSH_LOCK_TTL_SEC,
          'NX',
        )
        if (!acquired) return
      } catch {
        // Redis down: flush locally so receipts are not dropped.
      }
      const updated = await messageRepository.updateReadCursor(conversationId, userId, cursor)
      if (!updated) return
      await clearUnreadAndConvListCache(userId, conversationId)
      await publishServerFrameToConversation(conversationId, {
        t: 'READ',
        conversationId,
        userId,
        lastReadMessageId: cursor,
      })
    } catch (e) {
      console.warn('[messaging] flushReadReceipt failed', e)
    }
  },

  /** Phase 5: membership-checked lastSeq + gap hint for reconnect sync. */
  async getResumeSyncStates(
    userId: string,
    items: { conversationId: string; afterSeq?: number }[],
  ): Promise<Array<{ conversationId: string; latestSeq: number; hasGap: boolean }>> {
    const seqByConv = await conversationRepository.getResumeSyncStatesForUser(
      userId,
      items.map((it) => it.conversationId),
    )
    const out: Array<{ conversationId: string; latestSeq: number; hasGap: boolean }> = []
    for (const it of items) {
      const lastSeq = seqByConv.get(it.conversationId)
      if (lastSeq === undefined) continue
      const latestSeq = Number(lastSeq)
      const hasGap =
        it.afterSeq !== undefined && Number.isFinite(it.afterSeq) && it.afterSeq < latestSeq
      out.push({ conversationId: it.conversationId, latestSeq, hasGap })
    }
    return out
  },
}
