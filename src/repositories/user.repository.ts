import fs from 'fs/promises'
import path from 'path'
import { prisma, prismaRead } from '../config/database'
import { env } from '../config/env'
import { storageService } from '../services/storage.service'
import { withDbRetry } from '../utils/prismaRetry'
import { auditRepository } from './audit.repository'
import type { UserStatus } from '../models/types'

const ACCOUNT_ARCHIVE_DIR = path.join(process.cwd(), 'data', 'account-archives')

/** Shown wherever a permanently deleted account still appears (old chats, past rankings). */
export const DELETED_USER_DISPLAY_NAME = 'Deleted User'

/**
 * Remove a deleted account's face from the Rekognition collection and revoke the profile row, so
 * the same person registering a new account is not flagged as a duplicate of it. Best effort: a
 * failure is logged and the account deletion still stands.
 */
async function removeDeletedUserFace(userId: string): Promise<void> {
  try {
    const profile = await prisma.userFaceProfile.findUnique({
      where: { userId },
      select: { rekognitionFaceId: true },
    })
    if (!profile) return
    if (profile.rekognitionFaceId) {
      const { deleteFaceFromCollection } = await import('../lib/rekognition.client')
      try {
        await deleteFaceFromCollection(profile.rekognitionFaceId)
      } catch (err) {
        if ((err as { name?: string }).name !== 'InvalidParameterException') throw err
      }
    }
    const { faceVerificationRepository } = await import('./faceVerification.repository')
    await faceVerificationRepository.revokeProfile({ userId })
  } catch (err) {
    console.error('[AccountDeletion] face removal failed; remove it from the collection by hand', {
      userId,
      err,
    })
  }
}

/**
 * Write an account-deletion archive (PII) and return where it went. A private bucket when
 * ACCOUNT_ARCHIVE_S3_BUCKET is set, so the archive survives a MIG VM recreate and isn't split
 * across API nodes; otherwise local disk, as before.
 */
export async function writeAccountArchive(filename: string, json: string): Promise<string> {
  const archiveBucket = env.ACCOUNT_ARCHIVE_S3_BUCKET?.trim()
  if (archiveBucket) {
    const key = `account-archives/${filename}`
    await storageService.putObjectBuffer({
      bucket: archiveBucket,
      key,
      body: Buffer.from(json, 'utf8'),
      contentType: 'application/json',
      cacheControl: 'no-store',
    })
    return `s3://${archiveBucket}/${key}`
  }
  await fs.mkdir(ACCOUNT_ARCHIVE_DIR, { recursive: true })
  const location = path.join(ACCOUNT_ARCHIVE_DIR, filename)
  await fs.writeFile(location, json, 'utf8')
  return location
}

export const userRepository = {
  async create(data: {
    username: string
    publicId: bigint
    defaultPublicId: bigint
    status?: UserStatus
    lastIpAddress?: string | null
  }) {
    return prisma.user.create({
      data: {
        username: data.username,
        publicId: data.publicId,
        defaultPublicId: data.defaultPublicId,
        status: data.status ?? 'new',
        lastIpAddress: data.lastIpAddress ?? undefined,
      },
    })
  },

  /**
   * Case-insensitive handle lookup, ignoring permanently deleted accounts.
   * Uses the write client so uniqueness checks are not replica-stale.
   */
  async findOtherByUsernameInsensitive(username: string, excludeUserId?: string) {
    const value = username.trim()
    if (!value) return null
    return prisma.user.findFirst({
      where: {
        status: { not: 'deleted' },
        username: { equals: value, mode: 'insensitive' },
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
      select: { id: true },
    })
  },

  /**
   * Case-insensitive first+last display-name lookup. Empty last name matches null or "".
   * Ignores permanently deleted accounts. Uses the write client.
   */
  async findOtherByDisplayNameInsensitive(
    firstName: string,
    lastName: string | null | undefined,
    excludeUserId?: string,
  ) {
    const first = firstName.trim()
    if (!first) return null
    const last = lastName?.trim() ?? ''
    const lastFilter =
      last.length === 0
        ? [{ lastName: null }, { lastName: '' }]
        : [{ lastName: { equals: last, mode: 'insensitive' as const } }]
    return prisma.user.findFirst({
      where: {
        status: { not: 'deleted' },
        firstName: { equals: first, mode: 'insensitive' },
        OR: lastFilter,
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
      select: { id: true },
    })
  },

  async findById(id: string) {
    return withDbRetry(prismaRead, () =>
      prismaRead.user.findUnique({
        where: { id },
        include: {
          authIdentifiers: true,
          authPassword: true,
        },
      }),
    )
  },

  /** Status fields only — used when invalidating access after ban/suspend/revoke-all. */
  async findAuthStatusById(id: string) {
    return withDbRetry(prismaRead, () =>
      prismaRead.user.findUnique({
        where: { id },
        select: { id: true, status: true, suspendedUntil: true },
      }),
    )
  },

  /** Lean display rows for batch enrichment (guardian summaries, list cards) — one query. */
  async findDisplayRowsByIds(ids: string[]) {
    if (ids.length === 0) return []
    return withDbRetry(prismaRead, () =>
      prismaRead.user.findMany({
        where: { id: { in: ids } },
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
      }),
    )
  },

  async isAgentUser(id: string): Promise<boolean> {
    const row = await withDbRetry(prismaRead, () =>
      prismaRead.user.findUnique({
        where: { id },
        select: { isAgent: true },
      }),
    )
    return row?.isAgent === true
  },

  async findFirstSupportUser() {
    return prismaRead.user.findFirst({
      where: { isSupport: true, status: 'active' },
      select: { id: true, publicId: true },
      orderBy: { createdAt: 'asc' },
    })
  },

  /**
   * Resolve a user by any externally visible numeric ID:
   * - users.public_id (base)
   * - users.default_public_id
   * - users.current_vip_public_id (active rare overlay)
   */
  async findByPublicId(publicId: number) {
    const pid = BigInt(publicId)
    return prismaRead.user.findFirst({
      where: {
        OR: [{ publicId: pid }, { defaultPublicId: pid }, { currentVipPublicId: pid }],
      },
      include: { authIdentifiers: true, authPassword: true },
    })
  },

  /** Lean row for GET/PATCH /me (read replica). */
  async findForMe(userId: string) {
    return prismaRead.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        publicId: true,
        defaultPublicId: true,
        currentVipPublicId: true,
        firstName: true,
        lastName: true,
        gender: true,
        dateOfBirth: true,
        country: true,
        avatarUrl: true,
        bio: true,
        usernameUpdatedAt: true,
        passwordSet: true,
        isSupport: true,
        adminTags: true,
        authIdentifiers: {
          select: { provider: true, identifier: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { provider: 'asc' }],
        },
      },
    })
  },

  /**
   * Primary-DB lean row for JWT verify gate (ban/suspend must be visible without replica lag).
   */
  async findAuthGateById(userId: string) {
    return withDbRetry(prisma, () =>
      prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          firstName: true,
          lastName: true,
          publicId: true,
          avatarUrl: true,
          passwordSet: true,
          status: true,
          suspendedUntil: true,
          isSupport: true,
        },
      }),
    )
  },

  async updateProfile(
    id: string,
    data: {
      firstName?: string
      lastName?: string | null
      dateOfBirth?: Date | null
      country?: string | null
      gender?: string | null
      avatarUrl?: string | null
      bio?: string | null
      usernameUpdatedAt?: Date | null
      status?: UserStatus
      profileCompletedAt?: Date | null
      lastIpAddress?: string | null
    },
  ) {
    return prisma.user.update({
      where: { id },
      data,
    })
  },

  async updatePasswordSet(id: string, passwordSet: boolean) {
    return prisma.user.update({
      where: { id },
      data: { passwordSet },
    })
  },

  async updateLastIp(id: string, ip: string | null) {
    return prisma.user.update({
      where: { id },
      data: { lastIpAddress: ip ?? undefined },
    })
  },

  async getTokenVersion(id: string): Promise<number | null> {
    const u = await prismaRead.user.findUnique({
      where: { id },
      select: { tokenVersion: true },
    })
    return u?.tokenVersion ?? null
  },

  /** Bump global access invalidation (revoke-all, password change). Returns new version. */
  async incrementTokenVersion(id: string): Promise<number> {
    const u = await prisma.user.update({
      where: { id },
      data: { tokenVersion: { increment: 1 } },
      select: { tokenVersion: true },
    })
    return u.tokenVersion
  },

  async update(
    id: string,
    data: {
      vipSubscriptionActive?: boolean
      vipSubscriptionStartAt?: Date | null
      vipSubscriptionExpiresAt?: Date | null
      privacyInvisibleVisitor?: boolean
      privacyMysteryLive?: boolean
      privacyMysteryRank?: boolean
      privacyInvisibleOnline?: boolean
      privacyInvisibleOnlineAt?: Date | null
      privacyUpdatedAt?: Date | null
      status?: string
      suspendedUntil?: Date | null
      username?: string
      firstName?: string | null
      lastName?: string | null
      dateOfBirth?: Date | null
      country?: string | null
      gender?: string | null
      avatarUrl?: string | null
      lastIpAddress?: string | null
      [key: string]: unknown
    },
  ) {
    return prisma.user.update({
      where: { id },
      data,
    })
  },

  async updateFcmToken(id: string, token: string): Promise<void> {
    await prisma.user.update({
      where: { id },
      data: { fcmToken: token, fcmTokenUpdatedAt: new Date() },
    })
  },

  /**
   * Permanently delete an account once its grace period has ended.
   *
   * Archive (GDPR) first, then one transaction that:
   * - claims the `account_deletions` row (`isCancelled = false AND isDeleted = false`), so a login
   *   that cancelled the schedule a moment earlier wins and nothing is deleted ('skipped');
   * - deletes every sign-in identity (phone, email, Google/Apple/Facebook), passwords, sessions,
   *   devices and OTPs, so the same phone/email/social account can sign up again as a new user;
   * - deletes the profile's social data: follows both ways, visitors both ways, blocks both ways,
   *   free subscriptions, live reminders, reactions, posts/likes/tags, settings, location samples,
   *   live photo, and payment methods not tied to an in-flight withdrawal;
   * - releases the VIP number and blanks the profile (name "Deleted User", no avatar/bio/location).
   *
   * Kept, with the user row as an anonymous tombstone (`status = deleted`): wallet, ledger, gift,
   * withdrawal, agency-commission and moderation records, which other users' balances and the
   * accounts depend on, and the messages other people received. After the transaction the face is
   * removed from the Rekognition collection, so the same face can register on a new account.
   */
  async deleteAccountPermanently(
    userId: string,
    deletionId: string,
  ): Promise<'deleted' | 'skipped'> {
    const now = new Date()

    // Primary, not the replica: a login may have cancelled this schedule moments ago.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        authIdentifiers: true,
        authPassword: true,
        securityPassword: true,
        accountDeletion: true,
      },
    })
    if (!user) return 'skipped'
    const pending = user.accountDeletion
    if (!pending || pending.id !== deletionId || pending.isCancelled || pending.isDeleted) {
      return 'skipped'
    }

    const archivePayload = {
      userId: user.id,
      username: user.username,
      publicId: String(user.publicId),
      firstName: user.firstName,
      lastName: user.lastName,
      dateOfBirth: user.dateOfBirth?.toISOString(),
      country: user.country,
      gender: user.gender,
      avatarUrl: user.avatarUrl,
      status: user.status,
      createdAt: user.createdAt.toISOString(),
      authIdentifiers: user.authIdentifiers.map((a) => ({
        provider: a.provider,
        identifier: a.identifier,
        isVerified: a.isVerified,
      })),
      accountDeletion: user.accountDeletion
        ? {
            scheduledAt: user.accountDeletion.scheduledAt.toISOString(),
            deactivationUntil: user.accountDeletion.deactivationUntil.toISOString(),
            deletionAt: user.accountDeletion.deletionAt.toISOString(),
            reason: user.accountDeletion.reason,
          }
        : null,
      archivedAt: now.toISOString(),
    }
    const dataSize = JSON.stringify(archivePayload).length
    let archiveLocation: string | null = null
    const filename = `${userId}-${now.getTime()}.json`
    const archiveJson = JSON.stringify(archivePayload, null, 2)
    try {
      archiveLocation = await writeAccountArchive(filename, archiveJson)
    } catch (err) {
      archiveLocation = null
      console.error('[AccountDeletion] Archive write failed:', err)
    }

    await auditRepository.log({
      userId,
      actionType: 'ACCOUNT_DATA_ARCHIVED',
      actionStatus: 'success',
      actionDetails: {
        archiveLocation: archiveLocation ?? 'none',
        dataSize,
        deletedAt: now.toISOString(),
      },
    })

    // Users whose cached lists show this account: follow edges, block lists, DM partners.
    const [followEdges, blockEdges, conversationPartners] = await Promise.all([
      prisma.userFollow.findMany({
        where: { OR: [{ followerId: userId }, { followingId: userId }] },
        select: { followerId: true, followingId: true },
      }),
      prisma.blockList.findMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
        select: { blockerId: true },
      }),
      prisma.conversationMember.findMany({
        where: {
          userId: { not: userId },
          conversation: { members: { some: { userId } } },
        },
        select: { userId: true },
        distinct: ['userId'],
        take: 5000,
      }),
    ])

    const claimed = await prisma.$transaction(
      async (tx) => {
        const claim = await tx.accountDeletion.updateMany({
          where: { id: deletionId, userId, isCancelled: false, isDeleted: false },
          data: { isDeleted: true, deletedAt: now },
        })
        if (claim.count !== 1) return false

        const { agencyHostService } = await import('../services/agencyHost.service')
        await agencyHostService.handleHostAccountDeletion(userId, tx)
        await agencyHostService.handleAgentAccountDeletion(userId, tx)

        // Sign-in identities and devices: frees phone / email / OAuth ids for a new signup.
        await tx.authIdentifier.deleteMany({ where: { userId } })
        await tx.authPassword.deleteMany({ where: { userId } })
        await tx.securityPassword.deleteMany({ where: { userId } })
        await tx.session.deleteMany({ where: { userId } })
        await tx.deviceRegistry.deleteMany({ where: { userId } })
        await tx.deviceLinkedAccount.deleteMany({ where: { userId } })
        await tx.otpToken.deleteMany({ where: { userId } })

        // Social graph and profile content.
        await tx.userFollow.deleteMany({
          where: { OR: [{ followerId: userId }, { followingId: userId }] },
        })
        await tx.profileVisitor.deleteMany({
          where: { OR: [{ profileId: userId }, { visitorId: userId }] },
        })
        await tx.blockList.deleteMany({
          where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
        })
        await tx.userSubscriber.deleteMany({
          where: { OR: [{ subscriberId: userId }, { creatorId: userId }] },
        })
        await tx.broadcastReminder.deleteMany({
          where: { OR: [{ userId }, { creatorId: userId }] },
        })
        await tx.messageReaction.deleteMany({ where: { userId } })
        await tx.$executeRaw`
          UPDATE posts p
             SET likes_count = GREATEST(p.likes_count - 1, 0)
            FROM post_likes l
           WHERE l.post_id = p.id
             AND l.user_id = ${userId}::uuid
             AND p.user_id <> ${userId}::uuid`
        await tx.postLike.deleteMany({ where: { userId } })
        await tx.postTag.deleteMany({ where: { taggedUserId: userId } })
        await tx.post.deleteMany({ where: { userId } })
        await tx.userSettings.deleteMany({ where: { userId } })
        await tx.userLocationSample.deleteMany({ where: { userId } })
        await tx.userLivePhoto.deleteMany({ where: { userId } })
        await tx.userPaymentMethod.deleteMany({
          where: {
            userId,
            withdrawals: { none: { status: { notIn: ['PAID', 'FAILED', 'REJECTED'] } } },
          },
        })

        await tx.vipPublicId.updateMany({
          where: { currentOwnerId: userId },
          data: { currentOwnerId: null },
        })
        await tx.user.update({
          where: { id: userId },
          data: {
            username: DELETED_USER_DISPLAY_NAME,
            firstName: null,
            lastName: null,
            bio: null,
            dateOfBirth: null,
            country: null,
            gender: null,
            avatarUrl: null,
            lastIpAddress: null,
            lastLatitude: null,
            lastLongitude: null,
            lastLocationAccuracyM: null,
            lastLocatedAt: null,
            fcmToken: null,
            fcmTokenUpdatedAt: null,
            currentVipPublicId: null,
            vipPublicIdExpiresAt: null,
            adminTags: [],
            isTagged: false,
            status: 'deleted',
            tokenVersion: { increment: 1 },
          },
        })
        await tx.auditLog.create({
          data: {
            userId,
            actionType: 'ACCOUNT_PERMANENTLY_DELETED',
            actionStatus: 'success',
            actionDetails: {
              originalCreatedAt: user.createdAt.toISOString(),
              deletedAt: now.toISOString(),
              dataSize,
              archiveLocation: archiveLocation ?? undefined,
            },
          },
        })
        return true
      },
      { maxWait: 10_000, timeout: 60_000 },
    )
    if (!claimed) return 'skipped'

    await removeDeletedUserFace(userId)

    const [{ invalidateSocialCountsCache }, { cacheService }, { meService }, { RedisKeys }] =
      await Promise.all([
        import('../services/follow.service'),
        import('../services/cache.service'),
        import('../services/me.service'),
        import('../config/redis'),
      ])
    const affectedUserIds = new Set<string>([userId])
    for (const edge of followEdges) {
      affectedUserIds.add(edge.followerId)
      affectedUserIds.add(edge.followingId)
    }
    const staleKeys = [
      RedisKeys.userDeletionStatus(userId),
      RedisKeys.userAuthIdentifiers(userId),
      RedisKeys.userSecurityIdentifiers(userId),
      RedisKeys.userDevices(userId),
      RedisKeys.userSessions(userId),
      ...blockEdges.map((b) => RedisKeys.blockList(b.blockerId)),
      ...conversationPartners.map((m) => RedisKeys.userConversations(m.userId)),
      RedisKeys.userConversations(userId),
    ]
    try {
      await Promise.all([
        invalidateSocialCountsCache(...affectedUserIds),
        meService.invalidateUserCaches(userId),
        ...[...new Set(staleKeys)].map((k) => cacheService.delete(k)),
      ])
    } catch (err) {
      // The data is gone; stale cache entries expire on their own TTLs.
      console.warn('[AccountDeletion] cache invalidation failed', { userId, err })
    }
    return 'deleted'
  },

  /** Raw privacy toggles for read-gate composition (bulk). */
  async findPrivacyFlagsBulk(userIds: string[]) {
    if (userIds.length === 0) return []
    return prismaRead.user.findMany({
      where: { id: { in: userIds } },
      select: {
        id: true,
        privacyInvisibleVisitor: true,
        privacyMysteryLive: true,
        privacyMysteryRank: true,
        privacyInvisibleOnline: true,
        privacyInvisibleOnlineAt: true,
        privacyUpdatedAt: true,
      },
    })
  },

  async setIsTagged(userId: string, isTagged: boolean) {
    return prisma.user.update({
      where: { id: userId },
      data: { isTagged },
      select: { id: true, isTagged: true },
    })
  },

  async setAdminTags(userId: string, adminTags: string[]) {
    return prisma.user.update({
      where: { id: userId },
      data: { adminTags },
      select: { id: true, adminTags: true },
    })
  },
}
