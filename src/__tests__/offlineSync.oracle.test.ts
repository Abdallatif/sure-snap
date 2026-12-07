/**
 * This oracle checks when SureSnap's create-transaction mutation can leave
 * the queue, at the end of an outage and after a successful reconnect.
 * It owns the ping path and the query client's online mutation configuration.
 *
 * Submit Coffee offline, then receive HTTP 503 from Sure // → Coffee stays queued
 * Reconnect with Coffee and Lunch queued, both writes accepted // → Coffee, then Lunch
 * Ping Sure again after both writes succeed // → no further writes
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
 * The model reads the submitted captures only. The driver queues them
 * before or after the outage and observes paused mutations and POSTs.
 * On recovery, a slow first response lets the driver distinguish serial
 * success from simultaneous requests that happen to start in order.
 *
 * Health checks in these histories finish before the next starts. Policies
 * for overlapping pings and other HTTP errors, retries after a failed POST,
 * durable storage across reloads, and suggestions have separate contracts.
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
}))

const outageResults = ['offline', 'network failure', 502, 503, 504] as const
type Outage = typeof outageResults[number]
const sureOrigins = ['', 'https://sure.test', 'https://sure.test///'] as const
type SureOrigin = typeof sureOrigins[number]
const captureAmounts = fc.array(fc.integer({ min: 1, max: 100_000 }), { minLength: 1, maxLength: 5 })
const outageHistories = fc.record({
  amounts: captureAmounts,
  outage: fc.constantFrom(...outageResults),
  previouslyOnline: fc.boolean(),
  sureOrigin: fc.constantFrom(...sureOrigins),
})
type OutageHistory = fc.ArbitraryValue<typeof outageHistories>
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
    ping: (result: 200 | Exclude<Outage, 'offline'>) => Promise<void>
    settleDeliveries: () => Promise<void>
    snapshot: () => unknown
  }) => Promise<void>,
) {
  vi.useFakeTimers({ now: new Date('2026-12-07T10:00:00Z') })
  vi.resetModules()
  const browser = { online: false, health: 200 as number | 'network failure' }
  const posts: Array<{ name: string; amount: number }> = []
  const outcomes: Array<{ status: string; name?: string; error?: string }> = []
  const originalOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine')
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => browser.online })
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
    if (!input.startsWith(`${api}/accounts?`) || browser.health === 'network failure') {
      throw new TypeError('fetch failed')
    }
    return new Response('{}', { status: browser.health })
  })

  try {
    const { queryClient } = await import('../lib/queryClient')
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
        browser.online = false
        window.dispatchEvent(new Event('offline'))
        await settle()
      }
      const ping = async (result: 200 | Exclude<Outage, 'offline'>) => {
        browser.online = true
        browser.health = result
        window.dispatchEvent(new Event('online'))
        await settle()
      }
      const snapshot = () => ({
        posts: [...posts],
        paused: mutations.map(({ state }) => state.isPaused),
        outcomes: [...outcomes],
      })

      await settle()
      const settleDeliveries = () => vi.advanceTimersByTimeAsync(4 + amounts.length)
      await run({ submit, disconnect, ping, snapshot, settleDeliveries })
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
