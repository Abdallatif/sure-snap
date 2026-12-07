import { dehydrate, QueryClient } from '@tanstack/react-query'
import type { DehydrateOptions } from '@tanstack/react-query'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import type { PersistedClient } from '@tanstack/react-query-persist-client'
import { get, set, del, update } from 'idb-keyval'
import { createTransaction, ApiRequestError } from '@/api/client'
import { getApiConfig } from './onlineManager'
import { addEntry, addAttempt, updateAttempt } from './transactionHistory'
import type { TransactionAttempt, TransactionHistoryEntry } from './transactionHistory'
import type { CreateTransactionInput, Transaction } from '@/types'

type QueuedCapture = CreateTransactionInput & { _historyId?: string }

// Keep the response if a local write needs retrying after Sure accepted a POST.
const acceptedCaptures = new WeakMap<QueuedCapture, { result: Transaction; attemptId: string }>()

// --- Query Client ---

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: 'offlineFirst',
      gcTime: Infinity,
      staleTime: 5 * 60 * 1000, // 5 min default
    },
    mutations: {
      networkMode: 'online',
      gcTime: Infinity,
    },
  },
})

// --- IndexedDB Persister ---

const PERSISTED_CLIENT_KEY = 'REACT_QUERY_OFFLINE_CACHE'

export const dehydrateOptions: DehydrateOptions = {
  shouldDehydrateMutation: ({ state }) =>
    (state.isPaused || state.status === 'pending') && !acceptedCaptures.has(state.variables as QueuedCapture),
}

function withCurrentMutations(value: string) {
  const saved: PersistedClient = JSON.parse(value)
  // The throttled write may have captured an older queue. Read mutations
  // at write time so it cannot restore a capture that just succeeded.
  saved.clientState.mutations = dehydrate(queryClient, {
    ...dehydrateOptions,
    shouldDehydrateQuery: () => false,
  }).mutations
  return JSON.stringify(saved)
}

export const persister = createAsyncStoragePersister({
  key: PERSISTED_CLIENT_KEY,
  storage: {
    getItem: (key) => get(key),
    setItem: (key, value) => set(key, withCurrentMutations(value)),
    removeItem: (key) => del(key),
  },
  throttleTime: 1000,
})

// --- Mutation Defaults ---
// Functions can't be serialized to IndexedDB. After a page reload,
// resumed mutations need their mutationFn AND callbacks re-attached.
// Everything that should survive persistence must live here, not in
// the useMutation hook.

queryClient.setMutationDefaults(['transactions', 'create'], {
  mutationFn: async (input: QueuedCapture) => {
    const { _historyId, ...transaction } = input
    let accepted = acceptedCaptures.get(input)
    if (!accepted) {
      const config = getApiConfig()
      if (!config) throw new Error('API not configured')

      const attemptId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const attempt: TransactionAttempt = {
        id: attemptId,
        timestamp: Date.now(),
        status: 'pending',
        requestBody: { transaction },
      }
      if (_historyId) await addAttempt(_historyId, attempt)

      let result: Transaction
      try {
        result = await createTransaction(config, transaction)
      } catch (err) {
        if (_historyId) {
          await updateAttempt(_historyId, attemptId, {
            status: 'error',
            responseStatus: err instanceof ApiRequestError ? err.status : undefined,
            responseBody: err instanceof ApiRequestError ? err.body : undefined,
            errorMessage: err instanceof Error ? err.message : 'Unknown error',
          })
        }
        throw err
      }
      accepted = { result, attemptId }
      acceptedCaptures.set(input, accepted)
    }

    // Commit the removal before the app reports success, independently of
    // the next scheduled query-cache save.
    await update<string | undefined>(PERSISTED_CLIENT_KEY, (saved) =>
      saved === undefined ? undefined : withCurrentMutations(saved),
    )
    if (_historyId) {
      await updateAttempt(_historyId, accepted.attemptId, {
        status: 'success',
        responseStatus: 200,
        responseBody: accepted.result,
      })
    }
    return accepted.result
  },
  scope: { id: 'create-transaction' },
  retry: 3,

  onMutate: async (input: QueuedCapture) => {
    const historyId = `tx-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`
    input._historyId = historyId

    const entry: TransactionHistoryEntry = {
      transactionId: historyId,
      label: input.name || 'Transaction',
      createdAt: Date.now(),
      attempts: [],
    }
    await addEntry(entry)
  },

  onSettled: () => {
    queryClient.invalidateQueries({ queryKey: ['transactions'] })
  },
})
