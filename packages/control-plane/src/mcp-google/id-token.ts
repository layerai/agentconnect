/** Google ID tokens for `auth: google_id_token` MCP providers (docs/designs/mcp-provider-oauth.md). SECURITY: never log a token. */
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { refreshMarginMs, type McpProviderTokenService, type TokenResolution } from '../mcp-oauth/token-service.js'
import type { McpTokenResolver } from '../orchestrator/mcpUpstreamHeaders.js'
import type { McpProviderRecord, McpProviderRepo } from '../persistence/ports.js'

/** One upstream the deployment lets one organization call with a Google identity. */
export interface GoogleIdTokenTarget {
  orgId: string
  host: string
  audience: string
  /** The one MCP server, by name, that may use this entry. Unset: any server on the host that no other entry names. */
  server?: string
  /** The service account to sign in as, which the Control Plane's own must be allowed to mint ID tokens for. Unset: its own. */
  serviceAccount?: string
}

/** What a token is resolved for. */
export type GoogleIdTokenProvider = Pick<McpProviderRecord, 'name' | 'url'>

// Fixed, so no tenant input reaches these unguarded dials.
const METADATA_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default'
const IAM_CREDENTIALS_URL = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts'
// Relay replay waits on this, so a missing metadata server must fail fast.
const FETCH_TIMEOUT_MS = 5_000
// Keeps one replay or sweep from asking again for a failing token for each of its providers.
const FAILURE_BACKOFF_MS = 30_000

interface CachedToken {
  token: string
  issuedAt: number
  expiresAt: Date
}

export interface McpGoogleIdTokenServiceDeps {
  targets: readonly GoogleIdTokenTarget[]
  providers: McpProviderRepo
  /** Re-bind on the relay pool, inside the provider's serialization chain. */
  pushBinding: (orgId: OrgId, providerId: string, providerName: string) => Promise<void>
  clock: Clock
  fetch?: typeof fetch
  log?: { warn(obj: object, msg: string): void }
}

export class McpGoogleIdTokenService {
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<CachedToken | null>>()
  /** When a token whose last fetch failed may be asked for again. */
  private readonly retryAt = new Map<string, number>()
  /** The token last pushed per provider by this process. */
  private readonly pushed = new Map<string, string>()
  private sweeping = false

  constructor(private readonly deps: McpGoogleIdTokenServiceDeps) {}

  hostsFor(orgId: OrgId): string[] {
    return [...new Set(this.deps.targets.filter((t) => t.orgId === orgId).map((t) => t.host))]
  }

  /** The token for `provider`, or `not_connected` when the deployment does not allow this org to send one there. */
  async resolve(orgId: OrgId, provider: GoogleIdTokenProvider): Promise<TokenResolution> {
    const target = this.target(orgId, provider)
    if (!target) return { ok: false, reason: 'not_connected' }
    const cached = await this.tokenFor(target)
    if (!cached) return { ok: false, reason: 'unreachable' }
    return { ok: true, accessToken: cached.token, expiresAt: cached.expiresAt, rotated: false }
  }

  /** Re-bind each provider whose token changed since this process last pushed it. A call during a pass does nothing. */
  async sweep(): Promise<void> {
    if (this.deps.targets.length === 0 || this.sweeping) return
    this.sweeping = true
    // Every sweep retries, even the first one after a restart whose replay just failed.
    this.retryAt.clear()
    try {
      for (const provider of await this.deps.providers.listAll('google_id_token')) await this.rebind(provider)
    } finally {
      this.sweeping = false
    }
  }

  private async rebind(provider: McpProviderRecord): Promise<void> {
    try {
      const resolved = await this.resolve(provider.orgId, provider)
      if (!resolved.ok || this.pushed.get(provider.id) === resolved.accessToken) return
      await this.deps.pushBinding(provider.orgId, provider.id, provider.name)
      this.pushed.set(provider.id, resolved.accessToken)
    } catch (err) {
      this.deps.log?.warn({ providerId: provider.id, err }, 'mcp google id token: re-bind failed — skipped')
    }
  }

  private target(orgId: OrgId, { name, url }: GoogleIdTokenProvider): GoogleIdTokenTarget | undefined {
    if (!URL.canParse(url)) return undefined
    const { protocol, host } = new URL(url)
    if (protocol !== 'https:') return undefined
    const onHost = this.deps.targets.filter((t) => t.orgId === orgId && t.host === host)
    return onHost.find((t) => t.server === name) ?? onHost.find((t) => t.server === undefined)
  }

  private async tokenFor(target: GoogleIdTokenTarget): Promise<CachedToken | null> {
    const key = JSON.stringify([target.serviceAccount ?? null, target.audience])
    const now = this.deps.clock.now()
    const cached = this.cache.get(key)
    if (cached && cached.expiresAt.getTime() - now > refreshMarginMs(cached.issuedAt, cached.expiresAt)) return cached
    let flight = this.inFlight.get(key)
    if (!flight && now >= (this.retryAt.get(key) ?? 0)) {
      flight = this.fetchToken(key, target).finally(() => this.inFlight.delete(key))
      this.inFlight.set(key, flight)
    }
    const fresh = await flight
    if (fresh) return fresh
    // A metadata blip must not unbind a token that still works; the clock is read again because the wait can outlive it.
    return cached && cached.expiresAt.getTime() > this.deps.clock.now() ? cached : null
  }

  private async fetchToken(
    key: string,
    { audience, serviceAccount }: GoogleIdTokenTarget
  ): Promise<CachedToken | null> {
    try {
      const token = serviceAccount ? await this.mintAs(serviceAccount, audience) : await this.ownToken(audience)
      const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: unknown }
      if (typeof payload.exp !== 'number') throw new Error('no usable token returned')
      const fresh = { token, issuedAt: this.deps.clock.now(), expiresAt: new Date(payload.exp * 1000) }
      // Some GKE versions can answer with an expired token from their own cache.
      if (fresh.expiresAt.getTime() <= fresh.issuedAt) throw new Error('an expired token was returned')
      this.cache.set(key, fresh)
      return fresh
    } catch (err) {
      // A parse error quotes its input, so only the message of our own errors is safe to log.
      const reason = err instanceof SyntaxError ? 'unreadable token' : err instanceof Error ? err.message : 'unknown'
      this.retryAt.set(key, this.deps.clock.now() + FAILURE_BACKOFF_MS)
      this.deps.log?.warn({ reason }, 'mcp google id token: fetch failed')
      return null
    }
  }

  private async ownToken(audience: string): Promise<string> {
    // `format=full` puts the service account's email in the token, which IAP authorizes on.
    return (await this.metadata(`identity?${new URLSearchParams({ audience, format: 'full' })}`)).trim()
  }

  private async mintAs(serviceAccount: string, audience: string): Promise<string> {
    const { access_token: accessToken } = JSON.parse(await this.metadata('token')) as { access_token?: unknown }
    if (typeof accessToken !== 'string') throw new Error('metadata server returned no access token')
    const response = await this.fetch(`${IAM_CREDENTIALS_URL}/${encodeURIComponent(serviceAccount)}:generateIdToken`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience, includeEmail: true })
    })
    if (!response.ok) throw new Error(`IAM credentials API answered ${response.status} for ${serviceAccount}`)
    const { token } = JSON.parse(await response.text()) as { token?: unknown }
    if (typeof token !== 'string') throw new Error('IAM credentials API returned no token')
    return token
  }

  private async metadata(path: string): Promise<string> {
    const response = await this.fetch(`${METADATA_URL}/${path}`, { headers: { 'Metadata-Flavor': 'Google' } })
    if (!response.ok) throw new Error(`metadata server answered ${response.status}`)
    return response.text()
  }

  private fetch(url: string, init: RequestInit): Promise<Response> {
    return (this.deps.fetch ?? fetch)(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
  }
}

/** Google-token providers resolve from the operator's targets; every other one from its OAuth grant. */
export function withGoogleIdTokens(
  oauth: Pick<McpProviderTokenService, 'resolve'>,
  google: Pick<McpGoogleIdTokenService, 'resolve'>
): McpTokenResolver {
  return {
    // `allowNetwork: false` guards third-party authorization servers; these dials are fixed, short and their failures remembered.
    resolve: (orgId, provider, opts) =>
      provider.auth === 'google_id_token' ? google.resolve(orgId, provider) : oauth.resolve(orgId, provider.id, opts)
  }
}
