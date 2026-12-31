/**
 * Pub/Sub ingress — runs a generic webhook hook from Google Cloud Pub/Sub messages
 * (webhook-triggers-and-github-events.md, "Pub/Sub Delivery"). `RELAY_PUBSUB_TRIGGERS` maps
 * each subscription to a hook id; who may publish to its topic is the authentication.
 *
 * A message is acknowledged only once a daemon has admitted it. Until then Pub/Sub delivers it
 * again, to any relay of the pool, and the message id is the delivery key, so the daemon's ack
 * replay absorbs a repeat. A failed attempt is logged and not reported: the CP keeps the first
 * verdict of a delivery, which would show a run as failed after its retry succeeded.
 *
 * Payloads are NEVER logged.
 */
import type { Clock } from '@agentconnect.md/connection'
import type { RcRunReport } from '@agentconnect.md/protocol'
import type { Logger } from '../log.js'
import type { HookTable } from './hook-table.js'
import { dispatchHookFire, genericHookMsg, type HookIngressDeps } from './ingress.js'
import type { HookRateLimiter } from './rate-limit.js'

const PUBSUB_URL = 'https://pubsub.googleapis.com/v1'
const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token'

/** Messages of one subscription held at a time, dispatch retries included. */
export const PUBSUB_MAX_HELD = 10
/** Pub/Sub answers an empty pull after about 90 seconds. */
const PULL_TIMEOUT_MS = 120_000
const CALL_TIMEOUT_MS = 10_000
export const PUBSUB_ERROR_DELAY_MS = 5_000
const TOKEN_MARGIN_MS = 60_000

export interface PubsubIngressDeps extends Pick<HookIngressDeps, 'daemons' | 'report'> {
  /** Subscription (`projects/<project>/subscriptions/<name>`) → hook id. */
  triggers: Readonly<Record<string, string>>
  table: HookTable
  limiter: HookRateLimiter
  clock: Clock
  log: Logger
  fetch?: typeof fetch
}

export interface PubsubIngress {
  /** Stop pulling and hand every held message back. */
  stop(): Promise<void>
}

interface ReceivedMessage {
  ackId: string
  message: { messageId: string; data?: string }
}

export function startPubsubIngress(deps: PubsubIngressDeps): PubsubIngress {
  const { clock, log } = deps
  const request = deps.fetch ?? fetch
  const stopping = new AbortController()

  let token = { value: '', expiresAt: 0 }
  const accessToken = async (): Promise<string> => {
    if (clock.now() < token.expiresAt) return token.value
    const res = await request(TOKEN_URL, {
      headers: { 'metadata-flavor': 'Google' },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`metadata server answered ${res.status}`)
    const body = (await res.json()) as { access_token: string; expires_in: number }
    token = { value: body.access_token, expiresAt: clock.now() + body.expires_in * 1000 - TOKEN_MARGIN_MS }
    return token.value
  }

  const call = async (subscription: string, method: string, body: object, signal: AbortSignal): Promise<unknown> => {
    const res = await request(`${PUBSUB_URL}/${subscription}:${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal
    })
    if (!res.ok) {
      // A revoked or re-scoped token must not outlive the refusal.
      if (res.status === 401) token = { value: '', expiresAt: 0 }
      throw new Error(`${method} answered ${res.status}`)
    }
    return res.json()
  }

  const settle = async (subscription: string, method: string, body: object): Promise<void> => {
    try {
      await call(subscription, method, body, AbortSignal.timeout(CALL_TIMEOUT_MS))
    } catch (err) {
      // The ack deadline passes and Pub/Sub delivers it again.
      log.warn(`pubsub ingress: ${subscription}: ${(err as Error).message}`)
    }
  }
  /** A zero deadline returns the message now, so the subscription's own backoff applies. */
  const release = (subscription: string, ackIds: string[]): Promise<void> =>
    settle(subscription, 'modifyAckDeadline', { ackIds, ackDeadlineSeconds: 0 })

  /** Dispatch one message; undefined ⇒ admitted, otherwise why it was not. */
  const dispatch = async (
    hookId: string,
    { messageId, data }: ReceivedMessage['message']
  ): Promise<string | undefined> => {
    const rule = deps.table.getByHookId(hookId)
    // Disabled, deleted, unplaced, or this relay's table is not replayed yet.
    if (!rule || rule.kind !== 'webhook' || !rule.webhook) return 'no enabled webhook with this id'
    if (!deps.limiter.allow(hookId)) return 'rate limited'

    let verdict: RcRunReport | undefined
    await dispatchHookFire(
      { ...deps, report: (report) => (verdict = report) },
      rule,
      genericHookMsg(rule, {
        deliveryKey: messageId,
        text: Buffer.from(data ?? '', 'base64').toString('utf8'),
        firedAt: new Date(clock.now()).toISOString()
      })
    )
    if (verdict?.status !== 'accepted') return verdict?.reason ?? 'the hook changed'
    deps.report(verdict)
    return undefined
  }

  const run = async (subscription: string, hookId: string): Promise<void> => {
    const held = new Set<string>()
    let wake: (() => void) | undefined

    const deliver = async ({ ackId, message }: ReceivedMessage): Promise<void> => {
      const key = `${hookId}:${message.messageId}`
      const refused = await dispatch(hookId, message).catch((err: unknown) => String(err))
      // Already handed back by `stop`.
      if (!held.has(ackId)) return
      if (refused === undefined) {
        log.info(`pubsub ingress: delivered ${key}`)
        await settle(subscription, 'acknowledge', { ackIds: [ackId] })
      } else {
        log.warn(`pubsub ingress: ${key} not delivered, Pub/Sub will retry: ${refused}`)
        await release(subscription, [ackId])
      }
      held.delete(ackId)
      wake?.()
    }

    const pause = (ms?: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = ms === undefined ? undefined : clock.setTimeout(() => wake?.(), ms)
        wake = () => {
          wake = undefined
          if (timer !== undefined) clock.clearTimeout(timer)
          stopping.signal.removeEventListener('abort', wakeOnStop)
          resolve()
        }
        const wakeOnStop = (): void => wake?.()
        stopping.signal.addEventListener('abort', wakeOnStop)
      })

    while (!stopping.signal.aborted) {
      if (held.size >= PUBSUB_MAX_HELD) {
        await pause()
        continue
      }
      try {
        const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(PULL_TIMEOUT_MS)])
        const pulled = (await call(subscription, 'pull', { maxMessages: PUBSUB_MAX_HELD - held.size }, signal)) as {
          receivedMessages?: ReceivedMessage[]
        }
        for (const received of pulled.receivedMessages ?? []) {
          held.add(received.ackId)
          void deliver(received)
        }
      } catch (err) {
        if (stopping.signal.aborted) break
        log.warn(`pubsub ingress: ${subscription}: ${(err as Error).message}`)
        await pause(PUBSUB_ERROR_DELAY_MS)
      }
    }

    if (held.size > 0) {
      const ackIds = [...held]
      held.clear()
      await release(subscription, ackIds)
    }
  }

  const loops = Object.entries(deps.triggers).map(([subscription, hookId]) => run(subscription, hookId))
  if (loops.length > 0) log.info(`pubsub ingress: pulling ${loops.length} subscription(s)`)
  return {
    stop: async () => {
      stopping.abort()
      await Promise.all(loops)
    }
  }
}
