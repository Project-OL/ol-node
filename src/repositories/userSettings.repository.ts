import { prisma } from '../config/database'

export interface UserSettingsUpdateData {
  language?: string
  allowMsgFromMutual?: boolean
  allowMsgFromFollowing?: boolean
  allowMsgFromStranger?: boolean
  messagePushEnabled?: boolean
  liveOpenAlert?: boolean
}

export const userSettingsRepository = {
  async findByUserId(userId: string) {
    return prisma.userSettings.upsert({
      where: { userId },
      update: {},
      create: { userId },
    })
  },

  /** Read-only push prefs lookup — no upsert, so a message push never creates a settings row. */
  async findPushPrefs(userId: string) {
    return prisma.userSettings.findUnique({
      where: { userId },
      select: { messagePushEnabled: true, liveOpenAlert: true },
    })
  },

  async upsertSettings(userId: string, data: UserSettingsUpdateData) {
    return prisma.userSettings.upsert({
      where: { userId },
      update: {
        ...data,
      },
      create: {
        userId,
        ...data,
      },
    })
  },
}
