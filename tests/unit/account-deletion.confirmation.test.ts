import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = new Map<string, number>()
const redisGet = vi.fn(async (k: string) => (store.has(k) ? String(store.get(k)) : null))
function pipeline() {
  const ops: Array<() => number> = []
  const bump = (k: string, d: number) => {
    store.set(k, (store.get(k) ?? 0) + d)
    return store.get(k)!
  }
  const p = {
    incr: (k: string) => (ops.push(() => bump(k, 1)), p),
    decr: (k: string) => (ops.push(() => bump(k, -1)), p),
    expire: () => (ops.push(() => 1), p),
    exec: async () => ops.map((op) => [null, op()]),
  }
  return p
}
vi.mock('../../src/config/redis', () => ({
  redisClient: { get: (k: string) => redisGet(k), pipeline: () => pipeline() },
  RedisKeys: {
    accountDeletionRateLimit: (endpoint: string, userId: string) => `ratelimit:account-deletion:${endpoint}:${userId}`,
  },
}))

const { scheduleDeletionSchema } = await import('../../src/models/account-deletion.schemas')
const { scheduleDeletionAttempts, accountDeletionRateLimits } = await import('../../src/middlewares/rateLimitAuth')

const userId = 'u1'
const req = { userId } as never
const reply = {} as never
const SCHEDULE = `ratelimit:account-deletion:account.schedule-deletion:${userId}`
const FAILED = `ratelimit:account-deletion:account.schedule-deletion.failed:${userId}`

beforeEach(() => store.clear())

describe('scheduleDeletionSchema', () => {
  it('accepts the public ID alone, as a string or a number, ignoring spaces', () => {
    expect(scheduleDeletionSchema.parse({ publicId: ' 3421 6697 ' }).publicId).toBe('34216697')
    expect(scheduleDeletionSchema.parse({ publicId: 34216697 }).publicId).toBe('34216697')
  })

  it('still accepts the security PIN alone (older apps)', () => {
    expect(scheduleDeletionSchema.parse({ securityPassword: '123456' }).securityPassword).toBe('123456')
  })

  it('refuses an empty body and a non-numeric ID', () => {
    expect(scheduleDeletionSchema.safeParse({}).success).toBe(false)
    expect(scheduleDeletionSchema.safeParse({ reason: 'x' }).success).toBe(false)
    expect(scheduleDeletionSchema.safeParse({ publicId: 'abc' }).success).toBe(false)
  })
})

describe('schedule-deletion attempts', () => {
  it('a failed attempt gives back the daily slot, so the user can try again the same day', async () => {
    await accountDeletionRateLimits.scheduleDeletion(req, reply) // attempt 1 (fails below)
    await scheduleDeletionAttempts.recordFailure(userId)
    expect(store.get(SCHEDULE)).toBe(0)
    expect(store.get(FAILED)).toBe(1)

    await expect(accountDeletionRateLimits.scheduleDeletion(req, reply)).resolves.toBeUndefined()
  })

  it('a successful schedule uses the one slot per day', async () => {
    await accountDeletionRateLimits.scheduleDeletion(req, reply)
    await expect(accountDeletionRateLimits.scheduleDeletion(req, reply)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      statusCode: 429,
    })
  })

  it('10 failures in a day block further attempts', async () => {
    for (let i = 0; i < 9; i++) await scheduleDeletionAttempts.recordFailure(userId)
    await expect(scheduleDeletionAttempts.guardFailures(req, reply)).resolves.toBeUndefined()
    await scheduleDeletionAttempts.recordFailure(userId)
    await expect(scheduleDeletionAttempts.guardFailures(req, reply)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      statusCode: 429,
    })
  })
})
