import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeClock } from '@agentconnect.md/connection'
import type { RcHookAssign, RcRunReport, RdAck, RdMsg } from '@agentconnect.md/protocol'
import { HookTable } from './hook-table.js'
import { PUBSUB_ERROR_DELAY_MS, PUBSUB_MAX_HELD, startPubsubIngress, type PubsubIngress } from './pubsub-ingress.js'
import { HookRateLimiter } from './rate-limit.js'

const HOOK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DAEMON = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SUBSCRIPTION = 'projects/acme/subscriptions/alerts'

const RULE: RcHookAssign = {
  hookId: HOOK,
  kind: 'webhook',
  agentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  daemonId: DAEMON,
  configRevision: '3',
  dispatchRevision: '5',
  dispatchDaemonId: DAEMON,
  reviewPolicy: 'off',
  reportingMode: 'off',
  gateMode: 'informational',
  sessionMode: 'perDelivery',
  webhook: { urlToken: 'wh_secret', instructions: 'Triage it.' }
}

const clock = new FakeClock()
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
let table: HookTable
let sent: RdMsg[]
let reports: RcRunReport[]
/** Pub/Sub calls other than pulls, as `<method> <ack ids> [deadline]`. */
let settled: string[]
let pulls: Array<{ maxMessages: number }>
let queue: Array<{ ackId: string; message: { messageId: string; data?: string } }>
let pullStatus: number
let online: boolean
let answer: () => Promise<RdAck>
let ingress: PubsubIngress

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
const message = (id: string, text: string) => ({
  ackId: `ack-${id}`,
  message: { messageId: id, data: Buffer.from(text).toString('base64') }
})

/** Pub/Sub and the metadata server; an empty pull hangs until it is aborted, as a long poll does. */
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  if (url.startsWith('http://metadata.google.internal/')) {
    expect(new Headers(init?.headers).get('metadata-flavor')).toBe('Google')
    return json({ access_token: 'token', expires_in: 3600 })
  }
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token')
  const [name, method] = url.replace('https://pubsub.googleapis.com/v1/', '').split(':')
  expect(name).toBe(SUBSCRIPTION)
  const body = JSON.parse(String(init?.body)) as { maxMessages: number; ackIds: string[]; ackDeadlineSeconds?: number }
  if (method !== 'pull') {
    settled.push([method, ...body.ackIds, body.ackDeadlineSeconds].filter((part) => part !== undefined).join(' '))
    return json({})
  }
  pulls.push(body)
  if (pullStatus !== 200) return json({}, pullStatus)
  if (queue.length > 0) return json({ receivedMessages: queue.splice(0, body.maxMessages) })
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })
}) as typeof fetch

function start(limiter = new HookRateLimiter(clock)): void {
  ingress = startPubsubIngress({
    triggers: { [SUBSCRIPTION]: HOOK },
    table,
    daemons: () => ({
      get: () =>
        online
          ? ({
              supports: () => true,
              sendMsg: (msg: RdMsg) => {
                sent.push(msg)
                return answer()
              }
            } as never)
          : undefined
    }),
    report: (report) => reports.push(report),
    limiter,
    clock,
    log,
    fetch: fakeFetch
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  table = new HookTable()
  table.upsert(RULE)
  sent = []
  reports = []
  settled = []
  pulls = []
  queue = []
  pullStatus = 200
  online = true
  answer = () => Promise.resolve({ msgId: 'x', accepted: true })
})
afterEach(() => ingress.stop())

describe('Pub/Sub ingress', () => {
  it('runs the hook with the message and acknowledges it once a daemon admitted it', async () => {
    let admit!: (ack: RdAck) => void
    answer = () => new Promise((resolve) => (admit = resolve))
    queue = [message('1', '{"incident":"é"}')]
    start()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      source: 'hook',
      hookId: HOOK,
      deliveryKey: '1',
      msgId: `${HOOK}:1`,
      instructions: 'Triage it.',
      context: { source: 'webhook', body: '{"incident":"é"}', truncated: false }
    })
    expect(settled).toEqual([])

    admit({ msgId: 'x', accepted: true })
    await vi.waitFor(() => expect(settled).toEqual(['acknowledge ack-1']))
    expect(reports).toMatchObject([{ hookId: HOOK, deliveryKey: '1', status: 'accepted' }])
  })

  it('returns a message no daemon took, without recording a failed run', async () => {
    online = false
    queue = [message('1', '{}')]
    start()
    await vi.waitFor(async () => {
      clock.advance(1_000)
      expect(settled).toEqual(['modifyAckDeadline ack-1 0'])
    })
    expect(reports).toEqual([])
  })

  it('returns a message whose hook is not in the table', async () => {
    table.remove(HOOK)
    queue = [message('1', '{}')]
    start()
    await vi.waitFor(() => expect(settled).toEqual(['modifyAckDeadline ack-1 0']))
    expect(sent).toEqual([])
  })

  it('returns a message over the rate limit', async () => {
    queue = [message('1', '{}'), message('2', '{}')]
    start(new HookRateLimiter(clock, { capacity: 1, refillPerSec: 0 }))
    await vi.waitFor(() => expect(settled.sort()).toEqual(['acknowledge ack-1', 'modifyAckDeadline ack-2 0']))
    expect(sent).toHaveLength(1)
  })

  it('stops pulling while it holds the maximum, and resumes when one settles', async () => {
    const admits: Array<(ack: RdAck) => void> = []
    answer = () => new Promise((resolve) => admits.push(resolve))
    queue = Array.from({ length: PUBSUB_MAX_HELD + 1 }, (_, i) => message(String(i), '{}'))
    start(new HookRateLimiter(clock, { capacity: 100 }))
    await vi.waitFor(() => expect(sent).toHaveLength(PUBSUB_MAX_HELD))
    expect(pulls).toHaveLength(1)

    admits[0]!({ msgId: 'x', accepted: true })
    await vi.waitFor(() => expect(sent).toHaveLength(PUBSUB_MAX_HELD + 1))
    expect(pulls[1]).toMatchObject({ maxMessages: 1 })
  })

  it('waits before it pulls again after an error', async () => {
    pullStatus = 403
    start()
    await vi.waitFor(() => expect(clock.pending).toBeGreaterThan(0))
    expect(pulls).toHaveLength(1)
    pullStatus = 200
    queue = [message('1', '{}')]
    clock.advance(PUBSUB_ERROR_DELAY_MS)
    await vi.waitFor(() => expect(settled).toEqual(['acknowledge ack-1']))
  })

  it('hands held messages back when it stops', async () => {
    answer = () => new Promise(() => {})
    queue = [message('1', '{}')]
    start()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await ingress.stop()
    expect(settled).toEqual(['modifyAckDeadline ack-1 0'])
  })

  it('never logs a payload or the hook token', async () => {
    queue = [message('1', 'private-payload')]
    start()
    await vi.waitFor(() => expect(settled).toHaveLength(1))
    const lines = JSON.stringify(Object.values(log).flatMap((fn) => fn.mock.calls))
    expect(lines).toContain(`${HOOK}:1`)
    expect(lines).not.toMatch(/private-payload|wh_secret/)
  })
})
