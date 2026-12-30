import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { OrgId } from '../domain/ids.js'
import type { McpProviderRecord, McpProviderRepo } from '../persistence/ports.js'
import { McpGoogleIdTokenService, withGoogleIdTokens, type GoogleIdTokenTarget } from './id-token.js'

const ORG = OrgId('org-1')
const URL_OK = 'https://mcp.example.test/mcp'
const SERVER = { name: 'tools', url: URL_OK }
const HOUR = 3_600_000

const jwt = (expMs: number, n: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000), n })).toString('base64url')}.s`

function setup(providers: Partial<McpProviderRecord>[] = []) {
  const clock = new FakeClock(1_000_000)
  let minted = 0
  let broken = false
  let lifetime = HOUR
  let delay = 0
  const fetchMock = vi.fn(async () => {
    clock.advance(delay)
    if (broken) throw new Error('no metadata server')
    return new Response(jwt(clock.now() + lifetime, ++minted))
  })
  const pushBinding = vi.fn(async () => {})
  const service = new McpGoogleIdTokenService({
    targets: [{ orgId: ORG, host: 'mcp.example.test', audience: 'client-1' }],
    providers: {
      listAll: async (auth?: string) => providers.filter((p) => !auth || p.auth === auth)
    } as unknown as McpProviderRepo,
    pushBinding,
    clock,
    fetch: fetchMock as unknown as typeof fetch
  })
  return {
    clock,
    service,
    fetchMock,
    pushBinding,
    breakMetadata: (value = true) => (broken = value),
    mintWithLifetime: (ms: number) => (lifetime = ms),
    answerAfter: (ms: number) => (delay = ms)
  }
}

describe('McpGoogleIdTokenService', () => {
  it('only serves the listed organization and host, over https', async () => {
    const { service, fetchMock } = setup()
    for (const [org, url] of [
      [OrgId('org-2'), URL_OK],
      [ORG, 'http://mcp.example.test/mcp'],
      [ORG, 'https://mcp.example.test.evil.test/mcp'],
      [ORG, 'https://mcp.example.test:8443/mcp'],
      [ORG, 'not a url']
    ] as const) {
      expect(await service.resolve(org, { name: 'tools', url })).toEqual({ ok: false, reason: 'not_connected' })
    }
    expect(service.hostsFor(OrgId('org-2'))).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks for the listed audience with the email claim, and reuses the token until half its life', async () => {
    const { service, fetchMock, clock } = setup()
    const [first, joined] = await Promise.all([service.resolve(ORG, SERVER), service.resolve(ORG, SERVER)])
    expect(joined).toEqual(first)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ audience: 'client-1', format: 'full' })
    expect(init.headers).toEqual({ 'Metadata-Flavor': 'Google' })

    clock.advance(HOUR / 2 - 60_000)
    expect(await service.resolve(ORG, SERVER)).toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    clock.advance(120_000)
    expect(await service.resolve(ORG, SERVER)).not.toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps serving a still-valid token through a metadata failure, and nothing after it expires', async () => {
    const { service, clock, breakMetadata } = setup()
    const first = await service.resolve(ORG, SERVER)
    breakMetadata()
    clock.advance(HOUR * 0.75)
    expect(await service.resolve(ORG, SERVER)).toEqual(first)
    clock.advance(HOUR)
    expect(await service.resolve(ORG, SERVER)).toEqual({ ok: false, reason: 'unreachable' })
  })

  it('does not serve a token that expired while the metadata server hung', async () => {
    const { service, clock, breakMetadata, answerAfter } = setup()
    await service.resolve(ORG, SERVER)
    clock.advance(HOUR - 2_000)
    breakMetadata()
    answerAfter(5_000)
    expect(await service.resolve(ORG, SERVER)).toEqual({ ok: false, reason: 'unreachable' })
  })

  it('refuses a token that is already expired and keeps the valid one it holds', async () => {
    const { service, clock, mintWithLifetime } = setup()
    const first = await service.resolve(ORG, SERVER)
    mintWithLifetime(-60_000)
    clock.advance(HOUR * 0.75)
    expect(await service.resolve(ORG, SERVER)).toEqual(first)
  })

  it('asks a failing metadata server once per sweep, however many providers share the audience', async () => {
    const providers = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`,
      orgId: ORG,
      name: `tools-${i}`,
      url: URL_OK,
      auth: 'google_id_token' as const
    }))
    const { service, clock, fetchMock, pushBinding, breakMetadata } = setup(providers)
    breakMetadata()
    await service.sweep()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    clock.advance(60_000)
    await service.sweep()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(pushBinding).not.toHaveBeenCalled()

    breakMetadata(false)
    clock.advance(60_000)
    await service.sweep()
    expect(pushBinding).toHaveBeenCalledTimes(20)
  })

  it('retries on the next sweep although a fetch has just failed', async () => {
    const provider = { id: 'p1', orgId: ORG, name: 'tools', url: URL_OK, auth: 'google_id_token' as const }
    const { service, clock, pushBinding, breakMetadata } = setup([provider])
    breakMetadata()
    expect(await service.resolve(ORG, SERVER)).toEqual({ ok: false, reason: 'unreachable' })
    breakMetadata(false)
    clock.advance(10_000)
    await service.sweep()
    expect(pushBinding).toHaveBeenCalledTimes(1)
  })

  it('re-binds a provider only when its token changed', async () => {
    const provider = { id: 'p1', orgId: ORG, name: 'tools', url: URL_OK, auth: 'google_id_token' as const }
    const { service, clock, pushBinding } = setup([provider, { ...provider, id: 'p2', auth: 'headers' }])
    await service.sweep()
    await service.sweep()
    expect(pushBinding.mock.calls).toEqual([[ORG, 'p1', 'tools']])
    clock.advance(HOUR * 0.75)
    await service.sweep()
    expect(pushBinding).toHaveBeenCalledTimes(2)
  })
})

describe('a target with a server and a service account', () => {
  const HOST = 'mcp.example.test'
  const target = (extra: object) => ({ orgId: ORG, host: HOST, audience: 'client-1', ...extra })
  const SALES = 'sales@example.iam.gserviceaccount.com'
  const BILLING = 'billing@example.iam.gserviceaccount.com'

  function mintingSetup(targets: GoogleIdTokenTarget[], iamStatus = 200) {
    const clock = new FakeClock(1_000_000)
    const warn = vi.fn()
    const calls: { url: string; init: RequestInit }[] = []
    const service = new McpGoogleIdTokenService({
      targets,
      providers: { listAll: async () => [] } as unknown as McpProviderRepo,
      pushBinding: async () => {},
      clock,
      log: { warn },
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        if (url.endsWith('/token')) return Response.json({ access_token: 'cp-access' })
        const who = url.includes('generateIdToken')
          ? decodeURIComponent(url).match(/([^/]+):generateIdToken/)![1]
          : 'own'
        const token = `h.${Buffer.from(JSON.stringify({ exp: (clock.now() + HOUR) / 1000, who })).toString('base64url')}.s`
        return who === 'own' ? new Response(token) : Response.json({ token }, { status: iamStatus })
      }) as unknown as typeof fetch
    })
    const whoFor = async (name: string) => {
      const resolved = await service.resolve(ORG, { name, url: URL_OK })
      if (!resolved.ok) return resolved.reason
      return JSON.parse(Buffer.from(resolved.accessToken.split('.')[1]!, 'base64url').toString()).who as string
    }
    return { service, calls, warn, whoFor }
  }

  it('signs each named server in as its own account, on one host and audience', async () => {
    const { service, whoFor, calls } = mintingSetup([
      target({ server: 'admin-sales', serviceAccount: SALES }),
      target({ server: 'admin-billing', serviceAccount: BILLING })
    ])
    expect(await Promise.all([whoFor('admin-sales'), whoFor('admin-billing')])).toEqual([SALES, BILLING])
    expect(await whoFor('admin-sales')).toBe(SALES)
    const mints = calls.filter((c) => c.url.includes('generateIdToken'))
    expect(mints).toHaveLength(2)
    expect(mints[0]!.url).toBe(
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/sales%40example.iam.gserviceaccount.com:generateIdToken'
    )
    expect(mints[0]!.init.headers).toMatchObject({ Authorization: 'Bearer cp-access' })
    expect(JSON.parse(String(mints[0]!.init.body))).toEqual({ audience: 'client-1', includeEmail: true })
    expect(service.hostsFor(ORG)).toEqual([HOST])
  })

  it('refuses any other name when every entry for the host is named', async () => {
    const { whoFor, calls } = mintingSetup([target({ server: 'admin-sales', serviceAccount: SALES })])
    expect(await whoFor('admin-other')).toBe('not_connected')
    expect(calls).toEqual([])
  })

  it('falls back to the entry without a name, whatever the order', async () => {
    const { whoFor } = mintingSetup([target({}), target({ server: 'admin-sales', serviceAccount: SALES })])
    expect([await whoFor('admin-sales'), await whoFor('admin-other')]).toEqual([SALES, 'own'])
  })

  it('never falls back to the own identity when the account cannot be used, and logs no token', async () => {
    const { whoFor, warn } = mintingSetup([target({ server: 'admin-sales', serviceAccount: SALES })], 403)
    expect(await whoFor('admin-sales')).toBe('unreachable')
    expect(warn).toHaveBeenCalledWith({ reason: `IAM credentials API answered 403 for ${SALES}` }, expect.any(String))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('cp-access')
  })
})

describe('withGoogleIdTokens', () => {
  it('sends google providers to the identity token and every other one to its OAuth grant', async () => {
    const oauth = { resolve: vi.fn(async () => ({ ok: false as const, reason: 'not_connected' as const })) }
    const google = { resolve: vi.fn(async () => ({ ok: false as const, reason: 'unreachable' as const })) }
    const tokens = withGoogleIdTokens(oauth, google)
    const provider = { ...SERVER, id: 'g', auth: 'google_id_token' as const }
    await tokens.resolve(ORG, provider, { allowNetwork: false })
    expect(google.resolve).toHaveBeenCalledWith(ORG, provider)
    expect(oauth.resolve).not.toHaveBeenCalled()
    await tokens.resolve(ORG, { ...SERVER, id: 'o', auth: 'oauth2' }, { allowNetwork: false })
    expect(oauth.resolve).toHaveBeenCalledWith(ORG, 'o', { allowNetwork: false })
  })
})
