/**
 * This oracle checks the capture form's suggestions while transactions wait
 * for Sure. It owns the path from the create mutation to the suggestion chips
 * and from a selected chip back to a capture.
 *
 * Save Coffee offline with no cached history // → Coffee is offered
 * Change the transaction history limit // → Coffee still participates
 * Select Coffee and save again // → the form reuses Coffee's capture details
 *
 * For every named queued capture, the form considers it immediately under
 * the same filters, frequency ranking and five-chip cap as cached captures.
 * .claude/prd.md F4 and F7 specify the rules and the before-sync promise.
 * For every visible queued chip, selection fills the name and the available
 * details just as selection of a synced chip does. F4 and F9 specify filling
 * the name and tags. Decision by Abdallatif Sulaiman (GitHub Abdallatif),
 * 2026-12-07: queued and synced captures follow the same autofill rules.
 *
 * The ranking model scores a pool of eligible names and allows equal scores
 * in either order. The autofill model reads the original submitted fields.
 * The driver reads rendered chips and the input produced by a second save.
 * Histories keep one Sure instance and stay offline through both observations.
 */
import { oracleProperty, pass, violation, differs } from '@tanstack/oracles'
import { act, fireEvent, render, within } from '@testing-library/react'
import { onlineManager, QueryClientProvider } from '@tanstack/react-query'
import fc from 'fast-check'
import { vi } from 'vitest'
import { CaptureForm } from '../components/capture/CaptureForm'
import { SettingsProvider } from '../context/SettingsContext'
import { useSettings } from '../context/useSettings'
import { queryClient } from '../lib/queryClient'
import { seedSettings } from './helpers'
import en from '../i18n/en.json'
import type { AccountCollection, CategoryCollection, CreateTransactionInput, TagDetail, Transaction } from '../types'

vi.mock('idb-keyval', () => ({
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
  update: async () => {},
}))

const captureKey = ['transactions', 'create']
const accounts = [
  { id: 'cash', name: 'Cash', currency: 'USD', balance: '100', classification: 'asset', account_type: 'depository' },
  { id: 'bank', name: 'Bank', currency: 'EUR', balance: '100', classification: 'asset', account_type: 'depository' },
]
const categories = [
  { id: 'food', name: 'Food', classification: 'expense', color: '', icon: '', parent: null, subcategories_count: 0, created_at: '', updated_at: '' },
  { id: 'travel', name: 'Travel', classification: 'expense', color: '', icon: '', parent: null, subcategories_count: 0, created_at: '', updated_at: '' },
] satisfies CategoryCollection['categories']
const tags = [
  { id: 'morning', name: 'Morning', color: '#445566', created_at: '', updated_at: '' },
  { id: 'evening', name: 'Evening', color: '#667788', created_at: '', updated_at: '' },
] satisfies TagDetail[]
const merchantNames = ['Merchant A', 'Merchant B', 'Merchant C', 'Merchant D', 'Merchant E', 'Merchant F'] as const
const limits = [10, 100, 500] as const
const date = '2026-12-07'

function pagination(count: number, limit = 100) {
  return { page: 1, per_page: limit, total_count: count, total_pages: 1 }
}

function makeCapture(name: string, amount = 5, account = accounts[0], category = categories[0], tag: TagDetail | null = tags[0]): CreateTransactionInput {
  return {
    name, amount, date, account_id: account.id, category_id: category.id, currency: account.currency,
    tag_ids: tag ? [tag.id] : undefined, nature: 'expense',
  }
}

function seedPage(limit: number, names: readonly string[]) {
  const transactions: Transaction[] = names.map((name, index) => ({
    id: String(index), name, account: accounts[0], category: categories[0],
    date, amount: '5', currency: 'USD', notes: null, classification: 'expense',
    merchant: null, transfer: null, tags: [tags[1]], created_at: '', updated_at: '',
  }))
  queryClient.setQueryData(['transactions', limit], { transactions, pagination: pagination(names.length, limit) })
}

function ChangeHistoryLimit({ limit }: { limit: number }) {
  const { updateSettings } = useSettings()
  return <button onClick={() => updateSettings({ transactionsPerPage: limit })}>Change history limit</button>
}

async function withCaptureForm(
  limit: number,
  switchedLimit: number,
  run: (form: ReturnType<typeof within>, submit: (input: CreateTransactionInput) => Promise<void>, settle: () => Promise<void>) => Promise<void>,
) {
  vi.useFakeTimers({ now: new Date(date) })
  vi.stubGlobal('fetch', async () => { throw new TypeError('Network unavailable') })
  const previousOnline = onlineManager.isOnline()
  onlineManager.setOnline(false)
  queryClient.clear()
  seedSettings({ apiToken: 'token', enabledAccountIds: accounts.map(({ id }) => id), showTags: true, transactionsPerPage: limit })
  queryClient.setQueryData<AccountCollection>(['accounts'], { accounts, pagination: pagination(accounts.length) })
  queryClient.setQueryData<CategoryCollection>(['categories'], { categories, pagination: pagination(categories.length) })
  queryClient.setQueryData(['tags'], tags)
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(5) })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider>
        <ChangeHistoryLimit limit={switchedLimit} />
        <CaptureForm onToggleTransfer={() => {}} />
      </SettingsProvider>
    </QueryClientProvider>,
  )
  const submit = async (input: CreateTransactionInput) => {
    const mutation = queryClient.getMutationCache().build(queryClient, { mutationKey: captureKey })
    void mutation.execute(input).catch(() => {})
    await settle()
  }

  try {
    await run(within(view.container), submit, settle)
  } finally {
    view.unmount()
    queryClient.clear()
    onlineManager.setOnline(previousOnline)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
}

const limitPairs = fc.constantFrom(...limits.map((limit) => ({
  limit, switchedLimit: limits[(limits.indexOf(limit) + 1) % limits.length],
})))
const historyNames = fc.array(fc.constantFrom(...merchantNames), { maxLength: 9 })
const rankingHistories = fc.record({
  pages: limitPairs,
  queued: fc.array(fc.constantFrom(...merchantNames), { minLength: 1, maxLength: 4 }),
  cached: fc.option(historyNames, { nil: undefined }),
  switchedCache: fc.option(historyNames, { nil: undefined }),
  filter: fc.constantFrom('all', 'account mismatch', 'category mismatch', 'name match', 'name mismatch', 'matching tag'),
})
type RankingHistory = ReturnType<typeof rankingHistories.generate>['value']
const visibilityLaw = 'queued captures participate in ranking'
const autofillLaw = 'queued chips reuse the submitted details'
const approval = 'Decision by Abdallatif Sulaiman (GitHub Abdallatif), 2026-12-07.'

// Each eligible name earns one point for each matching capture, with a
// second point for matching the selected tag. Equal scores can trade places.
function scores(queued: readonly string[], cached: readonly string[], filter: RankingHistory['filter']) {
  return Object.fromEntries(merchantNames.map((name) => {
    const eligible = filter === 'all' || filter === 'matching tag' || (filter === 'name match' && name === 'Merchant A')
    const pendingCount = queued.filter((entry) => entry === name).length
    const cachedCount = cached.filter((entry) => entry === name).length
    return [name, eligible ? cachedCount + pendingCount * (filter === 'matching tag' ? 2 : 1) : 0]
  }))
}

oracleProperty({
  id: 'transaction-suggestions: queued captures are eligible',
  owns: ['src/hooks/useTransactionSuggestions.ts', 'src/hooks/useTransactions.ts', 'src/components/capture/SuggestionChips.tsx'],
  law: {
    statement: 'For every named queued capture, it participates in suggestions before sync under the usual filtering, ranking and five-chip cap at any configured history limit.',
    authority: `.claude/prd.md F4 and F7. ${approval}`,
    limits: 'Offline with a single Sure instance. Equal scores may trade places. Histories use one to four queued captures, up to six merchant names, three supported page limits, and one filter at a time.',
  },
  histories: {
    arbitrary: rankingHistories,
    runs: 20,
    fixedSeeds: [1207],
    states: ['no cached page', 'five-chip cap', 'history limit changed', 'queued tag changes the ranking'],
    constructed: [
      {
        name: 'empty cache before and after a settings change',
        enters: ['no cached page', 'history limit changed'],
        build: (base: RankingHistory): RankingHistory => ({ ...base, queued: ['Merchant A'], cached: undefined, switchedCache: undefined, filter: 'all' }),
      },
      {
        name: 'six candidates and a weighted repeat',
        enters: ['five-chip cap', 'history limit changed', 'queued tag changes the ranking'],
        build: (base: RankingHistory): RankingHistory => ({
          ...base, queued: ['Merchant F'], cached: merchantNames.slice(0, 5),
          switchedCache: ['Merchant A', 'Merchant A', ...merchantNames.slice(1, 5)], filter: 'matching tag',
        }),
      },
    ],
  },
  model: ({ queued, cached, switchedCache, filter }) => ({
    initial: scores([], cached ?? [], 'all'),
    submitted: scores(queued, cached ?? [], filter),
    switched: scores(queued, switchedCache ?? [], filter),
  }),
  driver: async ({ pages, queued, cached, switchedCache, filter }, observe) => {
    await withCaptureForm(pages.limit, pages.switchedLimit, async (form, submit, settle) => {
      if (cached) seedPage(pages.limit, cached)
      if (switchedCache) seedPage(pages.switchedLimit, switchedCache)
      const chips = () => form.queryAllByRole('button', { name: /^Merchant [A-F]$/ }).map((button: HTMLElement) => button.textContent ?? '')
      await settle()
      observe('initial', chips())
      for (const name of queued) await submit(makeCapture(name))
      const cache = queryClient.getMutationCache()
      const queuedState = cache.find({ mutationKey: captureKey, status: 'pending' })?.state
      if (!queuedState) throw new Error('The driver did not queue the captures')
      cache.build(queryClient, { mutationKey: [...captureKey, 'other'] }, {
        ...queuedState, variables: makeCapture('Merchant E'),
      })
      cache.build(queryClient, { mutationKey: captureKey }, {
        ...queuedState, status: 'success', isPaused: false, variables: makeCapture('Merchant F'),
      })
      await settle()
      if (filter === 'account mismatch') fireEvent.click(form.getByRole('button', { name: /^Bank/ }))
      if (filter === 'category mismatch') fireEvent.click(form.getByRole('button', { name: 'Travel' }))
      if (filter === 'matching tag') fireEvent.click(form.getByRole('button', { name: 'Morning' }))
      if (filter === 'name match' || filter === 'name mismatch') {
        const value = filter === 'name match' ? '  MERCHANT A  ' : 'missing'
        fireEvent.change(form.getByPlaceholderText(en['capture.descriptionPlaceholder']), { target: { value } })
      }
      observe('submitted', chips())
      if (!cached && !switchedCache) observe('reach', 'no cached page')
      if (filter === 'matching tag' && cached?.length === 5 && queued.includes('Merchant F')) {
        observe('reach', 'five-chip cap')
        observe('reach', 'queued tag changes the ranking')
      }
      fireEvent.click(form.getByRole('button', { name: 'Change history limit' }))
      await settle()
      observe('switched', chips())
      observe('reach', 'history limit changed')
    })
  },
  check: (_history, observations, expected) => {
    for (const checkpoint of ['initial', 'submitted', 'switched'] as const) {
      const names = observations.find((item) => item.checkpoint === checkpoint)?.value as string[] | undefined
      if (!names) return violation(checkpoint, 'the driver did not record suggestions', visibilityLaw)
      if (new Set(names).size !== names.length) return violation(checkpoint, 'the form showed duplicate chips', visibilityLaw)
      const points = expected[checkpoint]
      const ranked = Object.values(points).filter((score) => score > 0).sort((a, b) => b - a).slice(0, 5)
      const mismatch = differs(checkpoint, visibilityLaw, names.map((name) => points[name]), ranked)
      if (mismatch) return mismatch
    }
    return pass
  },
  calibrations: [{
    name: 'losing the only queued chip on a page change is rejected',
    law: visibilityLaw,
    history: { constructed: 'empty cache before and after a settings change' },
    corrupt: (trace) => trace.map((entry) => entry.checkpoint === 'switched' ? { ...entry, value: [] } : entry),
  }],
})

oracleProperty({
  id: 'transaction-suggestions: queued chips autofill',
  owns: ['src/hooks/useTransactionSuggestions.ts', 'src/hooks/useTransactions.ts', 'src/components/capture/CaptureForm.tsx#handleSuggestionSelect'],
  law: {
    statement: 'For every visible queued chip, selecting it reuses the submitted description and the details eligible for autofill.',
    authority: `.claude/prd.md F4 and F9, and the form’s existing autofill behavior for synced chips. ${approval}`,
    limits: 'One merchant and an empty form. Histories can include an earlier capture for that merchant, an unavailable account cache, or a description deliberately cleared after choosing the chip.',
  },
  histories: {
    arbitrary: fc.record({
      pages: limitPairs, name: fc.constantFrom(...merchantNames),
      cents: fc.integer({ min: 1, max: 100_000 }),
      account: fc.constantFrom(...accounts), category: fc.constantFrom(...categories),
      tag: fc.constantFrom(null, ...tags),
      priorCapture: fc.boolean(),
      accountCached: fc.boolean(),
      clearDescription: fc.boolean(),
    }),
    runs: 15,
    fixedSeeds: [1207],
    constructed: [{
      name: 'a queued capture with a tag',
      enters: [],
      build: (base) => ({
        ...base, tag: tags[0], priorCapture: true, accountCached: false, clearDescription: true,
      }),
    }],
  },
  model: ({ name, cents, account, category, tag, clearDescription }) => ({
    description: name,
    resubmitted: {
      name: clearDescription ? category.name : name,
      amount: cents / 100, account_id: account.id, category_id: category.id,
      currency: account.currency, tag_ids: tag ? [tag.id] : undefined,
    },
  }),
  driver: async ({ pages, name, cents, account, category, tag, priorCapture, accountCached, clearDescription }, observe) => {
    await withCaptureForm(pages.limit, pages.switchedLimit, async (form, submit, settle) => {
      if (!accountCached) queryClient.setQueryData<AccountCollection>(['accounts'], { accounts: [], pagination: pagination(0) })
      if (priorCapture) await submit(makeCapture(name, (cents + 1) / 100, account, category, tag))
      await submit(makeCapture(name, cents / 100, account, category, tag))
      const chip = form.queryByRole('button', { name })
      if (!chip) {
        observe('resubmitted', 'chip missing')
        return
      }
      fireEvent.click(chip)
      const description = form.getByPlaceholderText(en['capture.descriptionPlaceholder']) as HTMLInputElement
      observe('description', description.value)
      if (clearDescription) fireEvent.change(description, { target: { value: '' } })
      fireEvent.click(form.getByRole('button', { name: en['capture.submit'] }))
      await settle()
      const mutations = queryClient.getMutationCache().findAll({ mutationKey: captureKey })
      const expectedCount = priorCapture ? 3 : 2
      const input = mutations.length === expectedCount
        ? mutations.at(-1)?.state.variables as CreateTransactionInput | undefined
        : undefined
      if (!input) {
        observe('resubmitted', 'filled form could not be saved')
        return
      }
      observe('resubmitted', {
        name: input.name, amount: input.amount, account_id: input.account_id,
        category_id: input.category_id, currency: input.currency, tag_ids: input.tag_ids,
      })
    })
  },
  check: (_history, observations, expected) => {
    for (const checkpoint of ['resubmitted', 'description'] as const) {
      const observed = observations.find((item) => item.checkpoint === checkpoint)?.value
      const mismatch = differs(checkpoint, autofillLaw, observed, expected[checkpoint])
      if (mismatch) return mismatch
    }
    return pass
  },
  calibrations: [{
    name: 'losing the tags from a selected chip is rejected',
    law: autofillLaw,
    history: { constructed: 'a queued capture with a tag' },
    corrupt: (trace) => trace.map((entry) => entry.checkpoint === 'resubmitted'
      ? { ...entry, value: { ...(entry.value as CreateTransactionInput), tag_ids: undefined } }
      : entry),
  }],
})
