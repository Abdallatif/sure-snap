/**
 * Captures queued offline survive an app restart, drain in submission order,
 * and stay settled on the next restart. This checks the actual startup in
 * main.tsx and the create-transaction defaults in lib/queryClient.ts.
 *
 * ```
 * Capture Coffee and Lunch offline, close and reopen offline // two pending
 * Reconnect when Sure accepts both writes                  // Coffee, Lunch
 * Reopen immediately after sync reports success             // no further writes
 * Reopen with the first health check still pending          // no writes until Sure is reachable
 * Capture Coffee and Lunch in the same clock tick           // two separate history cards
 * Sure accepts Coffee after two failures                  // one card, three attempts, success
 * Sure rejects all four attempts for Coffee                // one card, four attempts, failure
 * ```
 *
 * A restart discards the query client and the in-memory history cache, while
 * keeping stored data. A pending badge before shutdown alone cannot prove
 * the capture will be there when the app returns. A successful retry should
 * update the capture's own history card and leave the earlier attempts visible.
 *
 * For every queue of captures saved offline, the pending count and payloads
 * survive an offline restart. Reconnecting sends each in submission order and
 * another restart after successful sync sends none again, even before the
 * next scheduled queue save
 * (README, Offline Behavior and .claude/prd.md F7 AC2–4 and AC10).
 * For every capture with zero to four failed responses before a success, the
 * initial request and up to three retries belong to one history card. Its
 * last recorded outcome is successful if Sure accepts within that budget, and
 * failed if Sure rejects all four (README, Offline Behavior and F7 AC7).
 *
 * The model reads submitted captures and the server's planned outcomes. The
 * driver observes the real header, POSTs and Transaction History cards. Its
 * storage substitute clones values across page sessions. A cold start with a
 * browser connection waits for a successful health check before sending saved
 * captures. Simultaneous captures each keep their own history card. The
 * duplicate check starts after the successful response has been recorded.
 * A request whose response never reached the app has an unknown outcome.
 */
import { QueryClientProvider, onlineManager } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles'
import type { Observation } from '@tanstack/oracles'
import { act, fireEvent, render, renderHook, within } from '@testing-library/react'
import fc from 'fast-check'
import type { PropsWithChildren } from 'react'
import type { Root } from 'react-dom/client'
import { vi } from 'vitest'
import type { CreateTransactionInput } from '../types'

const { disk, roots } = vi.hoisted(() => ({ disk: new Map<string, unknown>(), roots: new Set<Root>() }))

vi.mock('idb-keyval', () => ({
  get: async (key: string) => structuredClone(disk.get(key)),
  set: async (key: string, value: unknown) => { disk.set(key, structuredClone(value)) },
  del: async (key: string) => { disk.delete(key) },
  update: async (key: string, updater: (value: unknown) => unknown) => {
    disk.set(key, structuredClone(updater(structuredClone(disk.get(key)))))
  },
}))

vi.mock('react-dom/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-dom/client')>()
  return {
    ...original,
    createRoot: (container: Parameters<typeof original.createRoot>[0]) => {
      const root = original.createRoot(container)
      if (container instanceof HTMLElement && container.id === 'root') roots.add(root)
      return root
    },
  }
})

const captures = fc.array(fc.integer({ min: 1, max: 10_000 }), { minLength: 1, maxLength: 5 })
const restartHistories = fc.record({
  amounts: captures,
  offlineRestarts: fc.integer({ min: 1, max: 2 }),
  quickRestart: fc.boolean(),
})
const retryHistories = fc.record({ amount: fc.integer({ min: 1, max: 10_000 }), failures: fc.integer({ min: 0, max: 4 }) })
type RestartHistory = ReturnType<typeof restartHistories.generate>['value']

const restoreLaw = 'saved offline captures survive a restart'
const retryLaw = 'retry attempts stay with their capture'
const queued = 'queued before closing'
const restored = 'reopened offline'
const delivered = 'reconnected'
const settled = 'reopened after sync'
const historyPage = 'transaction history after sync'
const checking = 'waiting for the first health check'
const unreachable = 'after the failed health check'
const startupLaw = 'restored captures wait for Sure on cold startup'
const distinctLaw = 'same-tick captures have separate history cards'

function capture(amount: number, index: number): CreateTransactionInput {
  return {
    name: `Capture ${index + 1}`, amount, account_id: 'cash', category_id: 'food',
    date: '2026-12-07', currency: 'USD', nature: 'expense',
  }
}

function posted({ name, amount, account_id, date, category_id, currency, nature }: CreateTransactionInput) {
  return { name, amount, account_id, date, category_id, currency, nature }
}

function successfulHistoryCard({ name }: CreateTransactionInput) {
  return { name, count: 1, status: 'success', attempts: ['success'] }
}

function compare(observations: readonly Observation[], expected: Record<string, unknown>, law: string) {
  for (const [checkpoint, value] of Object.entries(expected)) {
    const matches = observations.filter((observation) => observation.checkpoint === checkpoint)
    if (matches.length === 0) return violation(checkpoint, 'The driver did not record this checkpoint', law)
    for (const observed of matches) {
      const mismatch = differs(checkpoint, law, observed.value, value)
      if (mismatch) return mismatch
    }
  }
  return pass
}

async function advance(ms = 1) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function historyStatus(element: Element) {
  if (element.querySelector('.lucide-check')) return 'success'
  if (element.querySelector('.lucide-circle-alert')) return 'error'
  if (element.querySelector('.lucide-clock')) return 'pending'
  return 'unknown'
}

// Every boot imports a new query client and mounts the real startup. Only
// storage and the fake Sure server are shared across sessions.
async function withApp(failures: number, run: (app: {
  start: (online: boolean, delayHealthCheck?: boolean) => Promise<void>
  close: () => Promise<void>
  submit: (...inputs: CreateTransactionInput[]) => Promise<void>
  reconnect: () => Promise<void>
  finishHealthCheck: (status: number) => Promise<void>
  snapshot: () => unknown
  readHistory: () => Promise<unknown>
}) => Promise<void>) {
  vi.useFakeTimers({ now: new Date('2026-12-07T12:00:00Z') })
  const connection = vi.spyOn(navigator, 'onLine', 'get')
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  localStorage.setItem('suresnap-settings', JSON.stringify({ backendUrl: 'https://sure.test', apiToken: 'token' }))
  const writes: ReturnType<typeof posted>[] = []
  const mount = document.createElement('div')
  mount.id = 'root'
  document.body.append(mount)
  let client: QueryClient | undefined
  let captureView: { unmount: () => void; result: { current: (input: CreateTransactionInput) => void } } | undefined
  let healthStatus = 200
  let delayHealthCheck = false
  let resolveHealthCheck: ((response: Response) => void) | undefined

  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    const endpoint = new URL(url)
    if (options?.method === 'POST' && endpoint.pathname === '/api/v1/transactions') {
      const { transaction }: { transaction: CreateTransactionInput } = JSON.parse(String(options.body))
      writes.push(posted(transaction))
      if (!navigator.onLine) throw new TypeError('Network unavailable')
      if (delayHealthCheck || healthStatus !== 200) return Response.json({}, { status: 503 })
      return writes.length <= failures
        ? Response.json({ error: 'Try again' }, { status: 500 })
        : Response.json({ id: `saved-${writes.length}`, ...transaction }, { status: 201 })
    }
    if (endpoint.pathname === '/api/v1/accounts') {
      if (endpoint.search === '?per_page=1') {
        if (delayHealthCheck) return new Promise<Response>((resolve) => { resolveHealthCheck = resolve })
        return Response.json({ accounts: [] }, { status: healthStatus })
      }
      return Response.json({ accounts: [] })
    }
    if (endpoint.pathname === '/api/v1/transactions') {
      return Response.json({ transactions: [], pagination: { total_pages: 1 } })
    }
    return Response.json([])
  })

  function providers(queryClient: QueryClient) {
    return function Providers({ children }: PropsWithChildren) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
  }

  async function close() {
    captureView?.unmount()
    captureView = undefined
    await act(async () => { for (const root of roots) root.unmount() })
    roots.clear()
    onlineManager.setEventListener(() => () => {})
    client?.clear()
    client = undefined
    vi.clearAllTimers()
  }

  async function start(online: boolean, holdHealthCheck = false) {
    vi.resetModules()
    delayHealthCheck = holdHealthCheck
    connection.mockReturnValue(online)
    onlineManager.setOnline(true)
    const { queryClient } = await import('../lib/queryClient')
    client = queryClient
    await act(async () => { await import('../main') })
    await advance()
    const { useCreateTransaction } = await import('../hooks/useCreateTransaction')
    captureView = renderHook(() => useCreateTransaction().mutate, { wrapper: providers(queryClient) })
  }

  async function submit(...inputs: CreateTransactionInput[]) {
    if (!captureView) throw new Error('The capture form requires an open app session')
    const mutate = captureView.result.current
    await act(async () => { for (const input of inputs) mutate(input) })
    await advance()
  }

  async function reconnect() {
    healthStatus = 200
    connection.mockReturnValue(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await advance()
  }

  async function finishHealthCheck(status: number) {
    if (!resolveHealthCheck) throw new Error('No health check is waiting for a response')
    healthStatus = status
    delayHealthCheck = false
    resolveHealthCheck(Response.json({ accounts: [] }, { status }))
    resolveHealthCheck = undefined
    await advance()
  }

  function snapshot() {
    const badge = mount.querySelector('header .text-blue-600')?.textContent
    return { pending: Number(badge ?? 0), writes: [...writes] }
  }

  async function readHistory() {
    if (!client) throw new Error('Transaction History requires an open app session')
    const { TransactionHistoryPage } = await import('../components/history/TransactionHistoryPage')
    const view = render(<TransactionHistoryPage onBack={() => {}} />, { wrapper: providers(client) })
    try {
      await advance()
      const main = within(view.container).getByRole('main')
      return within(main).queryAllByRole('button').map((card) => {
        fireEvent.click(card)
        return {
          name: card.querySelector('p')?.textContent,
          count: Number(card.querySelectorAll('p')[1]?.textContent?.match(/·\s*(\d+)/)?.[1]),
          status: historyStatus(card),
          attempts: Array.from(card.nextElementSibling?.children ?? [], historyStatus),
        }
      }).sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    } finally {
      view.unmount()
    }
  }

  try {
    await run({ start, close, submit, reconnect, finishHealthCheck, snapshot, readHistory })
  } finally {
    await close()
    disk.clear()
    mount.remove()
    localStorage.removeItem('suresnap-settings')
    connection.mockRestore()
    visibility.mockRestore()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
}

oracleProperty({
  id: 'capture recovery: reload the persisted queue',
  owns: ['src/main.tsx', 'src/lib/queryClient.ts#persister'],
  law: {
    statement: 'For every queue of captures saved offline, reopening offline preserves the queue and pending count, recovery delivers each capture in order, and reopening after successful sync sends no repeats.',
    authority: 'README.md, Offline Behavior and .claude/prd.md F7 AC2–4 and AC10. Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07, preventing replays immediately after successful sync.',
    limits: 'Sure returns successful responses after a healthy reconnect. The initial offline queue has reached storage before closing.',
  },
  histories: {
    arbitrary: restartHistories,
    runs: 12,
    fixedSeeds: [1207],
    states: ['multiple offline restarts', 'restart before the scheduled save'],
    constructed: [
      {
        name: 'reopen two times while offline',
        enters: ['multiple offline restarts'],
        build: (): RestartHistory => ({ amounts: [7, 11, 24], offlineRestarts: 2, quickRestart: false }),
      },
      {
        name: 'reopen immediately after Sure accepts multiple captures',
        enters: ['restart before the scheduled save'],
        build: (): RestartHistory => ({ amounts: [7, 11, 24], offlineRestarts: 1, quickRestart: true }),
      },
    ],
  },
  // Only the successful reconnect may turn submitted captures into writes.
  model: ({ amounts, quickRestart }) => {
    const waiting = { pending: amounts.length, writes: [] }
    const completed = { pending: 0, writes: amounts.map(capture).map(posted) }
    return {
      [queued]: waiting, [restored]: waiting, [delivered]: completed, [settled]: completed,
      ...(quickRestart && { [historyPage]: amounts.map(capture).map(successfulHistoryCard) }),
    }
  },
  driver: async ({ amounts, offlineRestarts, quickRestart }, observe) => {
    await withApp(0, async (app) => {
      await app.start(false)
      for (const input of amounts.map(capture)) await app.submit(input)
      await advance(2000)
      observe(queued, app.snapshot())

      for (let restart = 0; restart < offlineRestarts; restart++) {
        await app.close()
        await app.start(false)
        observe(restored, app.snapshot())
      }
      if (offlineRestarts === 2) observe('reach', 'multiple offline restarts')

      await app.reconnect()
      if (quickRestart) {
        observe('reach', 'restart before the scheduled save')
        observe(historyPage, await app.readHistory())
      } else {
        await advance(2000)
      }
      observe(delivered, app.snapshot())
      await app.close()
      await app.start(true)
      observe(settled, app.snapshot())
    })
  },
  check: (_history, observations, expected) => compare(observations, expected, restoreLaw),
  calibrations: [
    {
      name: 'an offline restart that loses all captures is rejected',
      history: { constructed: 'reopen two times while offline' },
      law: restoreLaw,
      corrupt: (trace) => trace.map((entry) => entry.checkpoint === restored
        ? { ...entry, value: { pending: 0, writes: [] } }
        : entry),
    },
    {
      name: 'resending an accepted capture is rejected',
      history: { constructed: 'reopen immediately after Sure accepts multiple captures' },
      law: restoreLaw,
      corrupt: (trace, { amounts }) => trace.map((entry) => {
        if (entry.checkpoint !== settled) return entry
        const writes = amounts.map(capture).map(posted)
        return { ...entry, value: { pending: 0, writes: [...writes, writes[0]] } }
      }),
    },
  ],
})

oracleProperty({
  id: 'capture recovery: respect the first Sure health check',
  owns: ['src/lib/onlineManager.ts#manage', 'src/lib/onlineManager.ts#ping'],
  law: {
    statement: 'For every persisted capture restored while browser networking is available, the first health check must confirm Sure is reachable before the queue sends a POST.',
    authority: 'README.md, Offline Behavior. Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07, applying that behavior on cold startup.',
    limits: 'The first ping eventually returns a gateway outage and the next ping succeeds.',
  },
  histories: {
    arbitrary: fc.record({ amounts: captures, status: fc.constantFrom(502, 503, 504) }),
    runs: 8,
    fixedSeeds: [1207],
    states: ['gateway outage at startup'],
    constructed: [{
      name: 'a delayed startup ping returns 503',
      enters: ['gateway outage at startup'],
      build: () => ({ amounts: [7, 11], status: 503 }),
    }],
  },
  model: ({ amounts }) => {
    const waiting = { pending: amounts.length, writes: [] }
    return { [checking]: waiting, [unreachable]: waiting, [delivered]: { pending: 0, writes: amounts.map(capture).map(posted) } }
  },
  driver: async ({ amounts, status }, observe) => {
    await withApp(0, async (app) => {
      await app.start(false)
      for (const input of amounts.map(capture)) await app.submit(input)
      await advance(2000)
      await app.close()
      await app.start(true, true)
      observe(checking, app.snapshot())
      await app.finishHealthCheck(status)
      observe('reach', 'gateway outage at startup')
      observe(unreachable, app.snapshot())
      await app.reconnect()
      await advance(2000)
      observe(delivered, app.snapshot())
    })
  },
  check: (_history, observations, expected) => compare(observations, expected, startupLaw),
  calibrations: [{
    name: 'sending one restored capture during the first check is rejected',
    history: { constructed: 'a delayed startup ping returns 503' },
    law: startupLaw,
    corrupt: (trace, { amounts }) => trace.map((entry) => entry.checkpoint === checking
      ? { ...entry, value: { pending: amounts.length, writes: [posted(capture(amounts[0], 0))] } }
      : entry),
  }],
})

oracleProperty({
  id: 'capture recovery: keep same-tick captures separate',
  owns: ['src/lib/queryClient.ts#onMutate', 'src/lib/transactionHistory.ts#addEntry'],
  law: {
    statement: 'For every burst of offline captures submitted in one clock tick, each has its own history card with the attempts for that individual capture.',
    authority: 'TransactionHistoryEntry.attempts. Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07, treating coincident submissions as separate captures.',
    limits: 'A burst contains at least two distinct captures and every POST succeeds.',
  },
  histories: {
    arbitrary: fc.array(fc.integer({ min: 1, max: 10_000 }), { minLength: 2, maxLength: 5 }),
    runs: 8,
    fixedSeeds: [1207],
    states: ['multiple captures at the same timestamp'],
    constructed: [{
      name: 'two offline submissions without advancing the clock',
      enters: ['multiple captures at the same timestamp'],
      build: () => [7, 11],
    }],
  },
  model: (amounts) => ({
    [historyPage]: amounts.map(capture).map(successfulHistoryCard),
  }),
  driver: async (amounts, observe) => {
    await withApp(0, async (app) => {
      await app.start(false)
      await app.submit(...amounts.map(capture))
      observe('reach', 'multiple captures at the same timestamp')
      await app.reconnect()
      await advance(2000)
      observe(historyPage, await app.readHistory())
    })
  },
  check: (_history, observations, expected) => compare(observations, expected, distinctLaw),
  calibrations: [{
    name: 'collapsing the history into one card is rejected',
    history: { constructed: 'two offline submissions without advancing the clock' },
    law: distinctLaw,
    corrupt: (trace) => trace.map((entry) => entry.checkpoint === historyPage
      ? { ...entry, value: [{ name: 'Capture 1', count: 2, status: 'success', attempts: ['success', 'success'] }] }
      : entry),
  }],
})

oracleProperty({
  id: 'capture recovery: record automatic retries',
  owns: ['src/lib/queryClient.ts', 'src/lib/transactionHistory.ts#addAttempt', 'src/lib/transactionHistory.ts#updateAttempt'],
  law: {
    statement: 'For every capture after Sure responds, the initial request and up to three retries belong to one history card and its final status reflects whether Sure accepted within that budget.',
    authority: 'README.md, Offline Behavior, and .claude/prd.md F7 AC7. Transaction History groups attempts by capture, as documented by TransactionHistoryEntry.attempts.',
    limits: 'One capture with explicit HTTP failures, and the history is opened after syncing settles.',
  },
  histories: {
    arbitrary: retryHistories,
    runs: 12,
    fixedSeeds: [1207],
    states: ['last retry succeeds', 'retries exhausted'],
    constructed: [
      { name: 'success on fourth request', enters: ['last retry succeeds'], build: (base) => ({ ...base, failures: 3 }) },
      { name: 'all four requests fail', enters: ['retries exhausted'], build: (base) => ({ ...base, failures: 4 }) },
    ],
  },
  // A response budget predicts both the requests and the user's history card.
  model: ({ amount, failures }) => {
    const input = capture(amount, 0)
    const count = Math.min(failures + 1, 4)
    const attempts = Array.from({ length: count }, (_, index) => index < failures ? 'error' : 'success')
    return {
      [delivered]: { pending: 0, writes: Array.from({ length: count }, () => posted(input)) },
      [historyPage]: [{ name: input.name, count, status: attempts.at(-1), attempts }],
    }
  },
  driver: async ({ amount, failures }, observe) => {
    await withApp(failures, async (app) => {
      await app.start(true)
      await app.submit(capture(amount, 0))
      await advance(8000)
      const history = await app.readHistory()
      if (failures === 3) observe('reach', 'last retry succeeds')
      if (failures === 4) observe('reach', 'retries exhausted')
      observe(delivered, app.snapshot())
      observe(historyPage, history)
    })
  },
  check: (_history, observations, expected) => compare(observations, expected, retryLaw),
  calibrations: [{
    name: 'a successful retry shown as a failure is rejected',
    history: { constructed: 'success on fourth request' },
    law: retryLaw,
    corrupt: (trace, { amount }) => trace.map((entry) => entry.checkpoint === historyPage
      ? { ...entry, value: [{ name: capture(amount, 0).name, count: 4, status: 'error', attempts: Array(4).fill('error') }] }
      : entry),
  }],
})
