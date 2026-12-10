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

  it('?direct=1 Android: 302 to the Play Store with the code as install referrer', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589?direct=1',
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' },
    })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.searchParams.get('id')).toBe('com.offoo.live')
    expect(loc.searchParams.get('referrer')).toBe('invite_code=34216589')
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('?direct=1 iPhone: 302 to the App Store', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589?direct=1',
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    })
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('https://apps.apple.com/app/id123')
  })

  it('iPhone: landing page that copies the code, App Store button first', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589',
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    expect(res.headers['cache-control']).toBe('no-store')
    const csp = String(res.headers['content-security-policy'])
    expect(csp).toContain("default-src 'none'")
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1]
    expect(nonce).toBeTruthy()
    expect(res.body).toContain(`<script nonce="${nonce}">`)
    expect(res.body).toContain('"OFFOO-INVITE:34216589"')
    expect(res.body).toContain('https://apps.apple.com/app/id123')
    expect(res.body).toContain('referrer=invite_code%3D34216589')
    expect(res.body.indexOf('data-go="ios"')).toBeLessThan(res.body.indexOf('data-go="play"'))
    // Hero background from the same mount point (CSP img-src 'self'), og:image absolute.
    expect(csp).toContain("img-src 'self'")
    expect(res.body).toContain('url("/invitation/assets/invite-bg-v1.webp")')
    expect(res.body).toMatch(
      /<meta property="og:image" content="http:\/\/localhost(:\d+)?\/invitation\/assets\/invite-bg-v1\.webp">/,
    )
  })

  it('serves the landing background as an immutable WebP', async () => {
    const res = await app.inject({ method: 'GET', url: '/invitation/assets/invite-bg-v1.webp' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/webp')
    expect(res.headers['cache-control']).toContain('immutable')
    expect(res.rawPayload.subarray(0, 4).toString()).toBe('RIFF')
    expect(res.rawPayload.subarray(8, 12).toString()).toBe('WEBP')
  })

  it('Android: Play button first, APK offered when one is uploaded', async () => {
    getPublicConfig.mockResolvedValue({
      ios: null,
      playStore: 'https://play.google.com/store/apps/details?id=com.offoo.live',
      android: {
        url: 'https://cdn.example/app.apk',
        versionName: '1',
        sizeBytes: 1,
        uploadedAt: '',
      },
    })
    const res = await app.inject({
      method: 'GET',
      url: '/invitation/open/34216589',
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain('data-go="ios"')
    expect(res.body.indexOf('data-go="play"')).toBeLessThan(res.body.indexOf('data-go="apk"'))
    expect(res.body).toContain('https://cdn.example/app.apk')
  })

  it('rejects a non-numeric code (no redirect or HTML injection)', async () => {
    for (const url of [
      '/invitation/open/%2F%2Fevil.example',
      '/invitation/open/%3Cscript%3E',
      '/invitation/open/%2F%2Fevil.example?direct=1',
    ]) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('INVALID_INVITE_CODE')
    }
  })

  it('no store link configured: page still shows the code; ?direct=1 is 404', async () => {
    getPublicConfig.mockResolvedValue({ ios: null, playStore: null, android: null })
    const page = await app.inject({ method: 'GET', url: '/invitation/open/1' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('The download link is not available yet.')
    const direct = await app.inject({ method: 'GET', url: '/invitation/open/1?direct=1' })
    expect(direct.statusCode).toBe(404)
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
