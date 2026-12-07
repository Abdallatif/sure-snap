/**
 * This oracle checks when SureSnap's create-transaction mutation can leave
 * the queue, at the end of an outage and after a successful reconnect.
 * It owns the ping path and the query client's online mutation configuration.
 *
 * Submit Coffee offline, then receive HTTP 503 from Sure // → Coffee stays queued
 * Reconnect with Coffee and Lunch queued, both writes accepted // → Coffee, then Lunch
 * Ping Sure again after both writes succeed // → no further writes
 * Start a new ping while an earlier one waits // → only the new ping can update reachability
 *
 * An outage can produce a response from a gateway while Sure is unavailable.
 * The queue waits for recovery and drains in submission order when Sure accepts
 * the writes. A later successful ping leaves completed captures alone.
 *
 * For every queued capture, a browser outage, a rejected health request, or
 * HTTP 502, 503, or 504 keeps the capture queued with zero transaction POSTs.
 * README.md, Offline Behavior, promises “queue and retry” when Sure is down.
 * On 2026-12-07 Abdallatif Sulaiman (GitHub Abdallatif) confirmed that these
 * three gateway responses count as an outage.
 *
 * For every queue of valid captures, recovery and successful writes result
 * in successful captures in submission order, with no repeat POSTs on later
 * successful pings. README.md, Submit, promises automatic sync on reconnect.
 * .claude/prd.md, Offline-First Sync, specifies “submission order.”
 *
 * For every pair of overlapping pings, only the most recently started ping
 * can update reachability and release queued captures. This policy is the
 * recommendation adopted by Abdallatif Sulaiman (GitHub Abdallatif) on
 * 2026-12-07. Reachability stays as it was while the latest ping is pending.
 *
 * The model reads the submitted captures only. The driver queues them
 * before or after the outage and observes paused mutations and POSTs.
 * On recovery, a slow first response lets the driver distinguish serial
 * success from simultaneous requests that happen to start in order.
 *
 * The overlapping histories keep the browser visible and the Sure settings
 * fixed. Other HTTP errors, retries after a failed POST, durable storage
 * across reloads, and suggestions have separate contracts.
 */
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles'
import type { Observation } from '@tanstack/oracles'
import fc from 'fast-check'
import { vi } from 'vitest'
import type { CreateTransactionInput } from '../types'

vi.mock('idb-keyval', () => ({
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
  update: async () => {},
}))

const outageResults = ['offline', 'network failure', 502, 503, 504] as const
type Outage = typeof outageResults[number]
type PingResult = 200 | Exclude<Outage, 'offline'>
type FinishPing = (result: PingResult) => Promise<void>
const sureOrigins = ['', 'https://sure.test', 'https://sure.test///'] as const
type SureOrigin = typeof sureOrigins[number]
const captureAmounts = fc.array(fc.integer({ min: 1, max: 100_000 }), { minLength: 1, maxLength: 5 })
const outageHistories = fc.record({
  amounts: captureAmounts,
  outage: fc.constantFrom(...outageResults),
  previouslyOnline: fc.boolean(),
  sureOrigin: fc.constantFrom(...sureOrigins),
})
type OutageHistory = ReturnType<typeof outageHistories.generate>['value']
const recoveryHistories = fc.record({
  amounts: captureAmounts,
  repeatPings: fc.integer({ min: 1, max: 4 }),
  precedingOutage: fc.constantFrom(...outageResults),
  sureOrigin: fc.constantFrom(...sureOrigins),
})

function captureName(index: number) {
  return `Capture ${index + 1}`
}

function expectedPosts(amounts: readonly number[]) {
  return amounts.map((amount, index) => ({ name: captureName(index), amount }))
}

const outageLaw = 'captures wait through an outage'
const orderLaw = 'recovery sends each capture in order'
const waited = 'outage'
const recovered = 'after recovery'
const repeated = 'after repeat pings'

async function withQueue(
  amounts: readonly number[],
  sureOrigin: SureOrigin,
  run: (browser: {
    submit: () => Promise<void>
    disconnect: () => Promise<void>
    ping: FinishPing
    startPing: () => FinishPing
    reachability: () => { status: string; sending: boolean }
    settleDeliveries: () => Promise<void>
    snapshot: () => unknown
  }) => Promise<void>,
) {
  vi.useFakeTimers({ now: new Date('2026-12-07T10:00:00Z') })
  vi.resetModules()
  let online = false
  const pendingPings: Array<(result: PingResult) => void> = []
  const posts: Array<{ name: string; amount: number }> = []
  const outcomes: Array<{ status: string; name?: string; error?: string }> = []
  const originalOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine')
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  localStorage.setItem('suresnap-settings', JSON.stringify({ backendUrl: sureOrigin, apiToken: 'token' }))
  const api = sureOrigin === '' ? '/api/v1' : 'https://sure.test/api/v1'

  // The substitute Sure server records the real client POST. Its response
  // reports the capture name so the driver can also observe mutation success.
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { transaction }: { transaction: CreateTransactionInput } = JSON.parse(String(init.body))
      posts.push({ name: transaction.name, amount: transaction.amount })
      const delay = posts.length === 1 ? 4 : 1
      await new Promise((resolve) => setTimeout(resolve, delay))
      if (input !== `${api}/transactions` || new Headers(init.headers).get('X-Api-Key') !== 'token') {
        return Response.json({ error: 'Unexpected transaction endpoint or key' }, { status: 401 })
      }
      return Response.json({ name: transaction.name }, { status: 201 })
    }
    if (!input.startsWith(`${api}/accounts?`)) throw new TypeError('fetch failed')
    return new Promise<Response>((resolve, reject) => {
      pendingPings.push((result) => {
        if (result === 'network failure') reject(new TypeError('fetch failed'))
        else resolve(new Response('{}', { status: result }))
      })
    })
  })

  try {
    const { queryClient } = await import('../lib/queryClient')
    const { connectionStatus } = await import('../lib/onlineManager')
    queryClient.mount()
    try {
      window.dispatchEvent(new Event('offline'))
      const settle = () => vi.advanceTimersByTimeAsync(0)
      const mutations: Array<{ state: { isPaused: boolean } }> = []
      const submit = async () => {
        amounts.forEach((amount, index) => {
          const mutation = queryClient.getMutationCache().build(queryClient, { mutationKey: ['transactions', 'create'] })
          mutations.push(mutation)
          void mutation.execute({
            name: captureName(index), amount, date: '2026-12-07', account_id: 'cash',
            category_id: 'food', currency: 'USD', nature: 'expense',
          }).then(
            (result) => { outcomes.push({ status: 'success', name: (result as { name: string }).name }) },
            (error: unknown) => { outcomes.push({ status: 'error', error: String(error) }) },
          )
        })
        await settle()
      }
      const disconnect = async () => {
        online = false
        window.dispatchEvent(new Event('offline'))
        await settle()
      }
      const startPing = (): FinishPing => {
        const index = pendingPings.length
        online = true
        window.dispatchEvent(new Event('online'))
        return async (result) => {
          pendingPings[index]?.(result)
          await settle()
        }
      }
      const ping: FinishPing = (result) => startPing()(result)
      const reachability = () => ({ status: connectionStatus.get(), sending: posts.length > 0 })
      const snapshot = () => ({
        posts: [...posts],
        paused: mutations.map(({ state }) => state.isPaused),
        outcomes: [...outcomes],
      })

      await settle()
      const settleDeliveries = async () => { await vi.advanceTimersByTimeAsync(4 + amounts.length) }
      await run({ submit, disconnect, ping, startPing, reachability, snapshot, settleDeliveries })
    } finally {
      queryClient.unmount()
      queryClient.clear()
    }
  } finally {
    if (originalOnline) Object.defineProperty(navigator, 'onLine', originalOnline)
    else Reflect.deleteProperty(navigator, 'onLine')
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
    else Reflect.deleteProperty(document, 'visibilityState')
    localStorage.removeItem('suresnap-settings')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
}

function checkCheckpoints(
  observations: readonly Observation[],
  expected: Record<string, unknown>,
  law: string,
) {
  for (const { checkpoint, value } of observations) {
    if (checkpoint === 'reach') continue
    const mismatch = differs(checkpoint, law, value, expected[checkpoint])
    if (mismatch) return mismatch
  }
  const missing = Object.keys(expected).find((name) => !observations.some(({ checkpoint }) => checkpoint === name))
  return missing === undefined ? pass : violation(missing, 'the driver did not record the checkpoint', law)
}

oracleProperty({
  id: 'offline-sync: captures wait',
  owns: ['src/lib/onlineManager.ts#ping'],
  law: {
    statement: 'For every queued capture, browser offline, a network failure, or a health response of 502, 503 or 504 keeps the capture queued and starts zero transaction POSTs.',
    authority: 'README.md, Offline Behavior. Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07, treating 502, 503 and 504 as an outage.',
    limits: 'One settled ping at a time. Other status codes, reload persistence, and read-side suggestions are separate contracts. Histories use one to five integer-valued captures.',
  },
  histories: {
    arbitrary: outageHistories,
    runs: 25,
    fixedSeeds: [1207],
    states: [...outageResults.map(String), 'outage after recovery'],
    constructed: [
      ...outageResults.map((outage) => ({
        name: String(outage),
        enters: [String(outage)],
        build: (base: OutageHistory): OutageHistory => ({ ...base, outage, previouslyOnline: false }),
      })),
      {
        name: 'new capture after a previously healthy ping fails',
        enters: ['outage after recovery', 'network failure'],
        build: (base: OutageHistory): OutageHistory => ({ ...base, outage: 'network failure', previouslyOnline: true }),
      },
    ],
  },
  // The outage contract owes a paused state for each capture and no writes.
  model: ({ amounts }) => ({
    [waited]: { posts: [], paused: amounts.map(() => true), outcomes: [] },
  }),
  driver: async ({ amounts, outage, previouslyOnline, sureOrigin }, observe) => {
    await withQueue(amounts, sureOrigin, async ({ submit, disconnect, ping, snapshot, settleDeliveries }) => {
      if (previouslyOnline) {
        await ping(200)
        observe('reach', 'outage after recovery')
      } else {
        await submit()
      }
      if (outage === 'offline') await disconnect()
      else await ping(outage)
      if (previouslyOnline) await submit()
      observe('reach', String(outage))
      observe(waited, snapshot())
      await ping(200)
      await settleDeliveries()
    })
  },
  check: (_history, observations, expected) => checkCheckpoints(observations, expected, outageLaw),
  calibrations: [{
    name: 'sending a paused capture is rejected',
    law: outageLaw,
    history: { constructed: 'offline' },
    corrupt: (trace, { amounts }) => trace.map((entry) => entry.checkpoint === waited
      ? { ...entry, value: { posts: expectedPosts(amounts.slice(0, 1)), paused: amounts.map(() => true), outcomes: [] } }
      : entry),
  }],
})

oracleProperty({
  id: 'offline-sync: recovery sends in order',
  owns: ['src/lib/queryClient.ts#queryClient', 'src/lib/onlineManager.ts#ping'],
  law: {
    statement: 'For every queue of valid captures, when Sure recovers and accepts the writes, the captures succeed in submission order, and subsequent successful pings send no duplicates.',
    authority: 'README.md, Submit. .claude/prd.md, Offline-First Sync, acceptance criteria 3 and 10.',
    limits: 'Successful POSTs in a single session. Histories use one to five integer-valued captures and up to four subsequent pings.',
  },
  histories: {
    arbitrary: recoveryHistories,
    runs: 25,
    fixedSeeds: [1207],
    states: ['single capture', 'multiple queued captures', 'repeated recovery', 'same-origin recovery'],
    constructed: [
      {
        name: 'one queued capture',
        enters: ['single capture'],
        build: (base) => ({ ...base, amounts: base.amounts.slice(0, 1) }),
      },
      {
        name: 'multiple queued captures',
        enters: ['multiple queued captures', 'repeated recovery'],
        build: (base) => ({ ...base, amounts: [1, 2, ...base.amounts.slice(0, 3)], repeatPings: 2 }),
      },
      {
        name: 'same-origin recovery',
        enters: ['same-origin recovery'],
        build: (base) => ({ ...base, sureOrigin: '' as const }),
      },
    ],
  },
  // An accepting server writes every submitted capture in order. The
  // repeated observations must show the same writes and successful results.
  model: ({ amounts, repeatPings }) => {
    const posts = expectedPosts(amounts)
    const result = {
      posts,
      paused: amounts.map(() => false),
      outcomes: posts.map(({ name }) => ({ name, status: 'success' })),
    }
    return Object.fromEntries([
      [recovered, result],
      ...Array.from({ length: repeatPings }, (_, index) => [`${repeated} ${index + 1}`, result]),
    ])
  },
  driver: async ({ amounts, repeatPings, precedingOutage, sureOrigin }, observe) => {
    await withQueue(amounts, sureOrigin, async ({ submit, ping, snapshot, settleDeliveries }) => {
      await submit()
      observe('reach', amounts.length === 1 ? 'single capture' : 'multiple queued captures')
      if (precedingOutage !== 'offline') await ping(precedingOutage)
      await ping(200)
      await settleDeliveries()
      observe(recovered, snapshot())
      for (let index = 1; index <= repeatPings; index++) {
        await ping(200)
        await settleDeliveries()
        observe(`${repeated} ${index}`, snapshot())
      }
      if (repeatPings > 1) observe('reach', 'repeated recovery')
      if (sureOrigin === '') observe('reach', 'same-origin recovery')
    })
  },
  check: (_history, observations, expected) => checkCheckpoints(observations, expected, orderLaw),
  calibrations: [
    {
      name: 'reordered writes are rejected',
      law: orderLaw,
      history: { constructed: 'multiple queued captures' },
      corrupt: (trace) => trace.map((entry) => {
        if (entry.checkpoint !== recovered) return entry
        const value = entry.value as { posts: unknown[] }
        return { ...entry, value: { ...value, posts: [...value.posts].reverse() } }
      }),
    },
    {
      name: 'a repeat write is rejected',
      law: orderLaw,
      history: { constructed: 'one queued capture' },
      corrupt: (trace) => trace.map((entry) => {
        if (entry.checkpoint !== `${repeated} 1`) return entry
        const value = entry.value as { posts: unknown[] }
        return { ...entry, value: { ...value, posts: [...value.posts, ...value.posts] } }
      }),
    },
  ],
})

const pingResults = [200, 'network failure', 502, 503, 504] as const
const overlappingHistories = fc.record({
  amounts: captureAmounts,
  sureOrigin: fc.constantFrom(...sureOrigins),
  olderResult: fc.constantFrom(...pingResults),
  newestResult: fc.constantFrom(...pingResults),
  olderFinishesFirst: fc.boolean(),
})
type OverlapHistory = ReturnType<typeof overlappingHistories.generate>['value']

const freshnessLaw = 'only the newest ping can change reachability'
const firstCompletion = 'after first ping finishes'
const bothComplete = 'after both pings finish'

oracleProperty({
  id: 'offline-sync: newest ping decides',
  owns: ['src/lib/onlineManager.ts#ping', 'src/lib/onlineManager.ts#manage'],
  law: {
    statement: 'For every pair of overlapping pings, only the most recently started ping can update reachability and release queued captures.',
    authority: 'Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07, adopting the newest-started ping as authoritative.',
    limits: 'Two pings overlap in a visible tab with fixed Sure settings. Recovery and gateway or transport failures use the same fixtures as the sequential cases.',
  },
  histories: {
    arbitrary: overlappingHistories,
    runs: 25,
    fixedSeeds: [1207],
    states: ['stale success after failure', 'stale failure after success', 'older result while latest waits'],
    constructed: [
      {
        name: 'older success completes after newest failure',
        enters: ['stale success after failure'],
        build: (base: OverlapHistory): OverlapHistory => ({
          ...base, olderResult: 200, newestResult: 503, olderFinishesFirst: false,
        }),
      },
      {
        name: 'older failure completes after newest success',
        enters: ['stale failure after success'],
        build: (base: OverlapHistory): OverlapHistory => ({
          ...base, olderResult: 'network failure', newestResult: 200, olderFinishesFirst: false,
        }),
      },
      {
        name: 'older success completes while newest waits',
        enters: ['older result while latest waits'],
        build: (base: OverlapHistory): OverlapHistory => ({
          ...base, olderResult: 200, newestResult: 503, olderFinishesFirst: true,
        }),
      },
    ],
  },
  // The newest response alone decides whether a paused capture can start.
  // Before that response, the last known state comes from the offline event.
  model: ({ newestResult, olderFinishesFirst }) => {
    const newest = newestResult === 200
      ? { status: 'online', sending: true }
      : { status: 'server-unreachable', sending: false }
    return {
      [firstCompletion]: olderFinishesFirst ? { status: 'offline', sending: false } : newest,
      [bothComplete]: newest,
    }
  },
  driver: async ({ amounts, sureOrigin, olderResult, newestResult, olderFinishesFirst }, observe) => {
    await withQueue(amounts, sureOrigin, async ({ submit, startPing, reachability, ping, settleDeliveries }) => {
      await submit()
      const older = startPing()
      const newest = startPing()
      if (olderFinishesFirst) {
        observe('reach', 'older result while latest waits')
        await older(olderResult)
      } else {
        if (olderResult === 200 && newestResult !== 200) observe('reach', 'stale success after failure')
        if (olderResult !== 200 && newestResult === 200) observe('reach', 'stale failure after success')
        await newest(newestResult)
      }
      observe(firstCompletion, reachability())
      if (olderFinishesFirst) await newest(newestResult)
      else await older(olderResult)
      observe(bothComplete, reachability())
      await ping(200)
      await settleDeliveries()
    })
  },
  check: (_history, observations, expected) => checkCheckpoints(observations, expected, freshnessLaw),
  calibrations: [{
    name: 'stale success cannot reopen a failed connection',
    law: freshnessLaw,
    history: { constructed: 'older success completes after newest failure' },
    corrupt: (trace) => trace.map((entry) => entry.checkpoint === bothComplete
      ? { ...entry, value: { status: 'online', sending: true } }
      : entry),
  }],
})
