import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHttpTestApp } from './helpers/http-test-app'

const getPublicConfig = vi.fn()

vi.mock('../../src/services/appDownloadConfig.service', () => ({
  appDownloadConfigService: { getPublicConfig: (...a: unknown[]) => getPublicConfig(...a) },
}))
vi.mock('../../src/services/host-invitation.service', () => ({ hostInvitationService: {} }))
vi.mock('../../src/middlewares/auth.middleware', () => ({ authenticate: async () => {} }))

import invitationRoutes from '../../src/routes/v1/invitation.routes'
import { completeProfileBodySchema } from '../../src/models/schemas'

describe('HTTP: GET /invitation/open/:code (public share link)', () => {
  let app: Awaited<ReturnType<typeof createHttpTestApp>>

  beforeEach(async () => {
    getPublicConfig.mockReset()
    getPublicConfig.mockResolvedValue({
      ios: 'https://apps.apple.com/app/id123',
      playStore: 'https://play.google.com/store/apps/details?id=com.offoo.live',
      android: null,
    })
    app = await createHttpTestApp(invitationRoutes, { prefix: '/invitation' })
  })

  afterEach(async () => {
    await app.close()
  })

  it('Android: 302 to the Play Store with the code as install referrer', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589',
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' },
    })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.searchParams.get('id')).toBe('com.offoo.live')
    expect(loc.searchParams.get('referrer')).toBe('invite_code=34216589')
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('iPhone: 302 to the App Store', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589',
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    })
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('https://apps.apple.com/app/id123')
  })

  it('rejects a non-numeric code (no redirect injection)', async () => {
    const res = await app.inject({ method: 'GET', url: '/invitation/open/%2F%2Fevil.example' })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('INVALID_INVITE_CODE')
  })

  it('404 when no store link is configured', async () => {
    getPublicConfig.mockResolvedValue({ ios: null, playStore: null, android: null })
    const res = await app.inject({ method: 'GET', url: '/invitation/open/1' })
    expect(res.statusCode).toBe(404)
  })
})

describe('complete-profile body: inviteCode (additive, optional)', () => {
  const base = { firstName: 'A', country: 'IN', gender: 'female' as const }

  it('old clients without inviteCode still validate', () => {
    const r = completeProfileBodySchema.safeParse(base)
    expect(r.success).toBe(true)
    expect(r.success && r.data.inviteCode).toBeUndefined()
  })

  it('empty string / null mean "no code"', () => {
    for (const inviteCode of ['', '   ', null]) {
      const r = completeProfileBodySchema.safeParse({ ...base, inviteCode })
      expect(r.success).toBe(true)
      expect(r.success && r.data.inviteCode).toBeUndefined()
    }
  })

  it('keeps a trimmed code', () => {
    const r = completeProfileBodySchema.safeParse({ ...base, inviteCode: ' 34216589 ' })
    expect(r.success && r.data.inviteCode).toBe('34216589')
  })
})
