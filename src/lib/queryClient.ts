import { QueryClient } from '@tanstack/react-query'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import { get, set, del } from 'idb-keyval'
import { createTransaction, ApiRequestError } from '@/api/client'
import { getApiConfig } from './onlineManager'
import { addEntry, addAttempt, updateAttempt } from './transactionHistory'
import type { TransactionAttempt, TransactionHistoryEntry } from './transactionHistory'
import type { CreateTransactionInput } from '@/types'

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

export const persister = createAsyncStoragePersister({
  storage: {
    getItem: (key) => get(key),
    setItem: (key, value) => set(key, value),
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
  mutationFn: async (input: CreateTransactionInput) => {
    const config = getApiConfig()
    if (!config) throw new Error('API not configured')

    const txId = (input as CreateTransactionInput & { _historyId?: string })._historyId
      ?? `tx-${Date.now()}`
    const attemptId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

    const attempt: TransactionAttempt = {
      id: attemptId,
      timestamp: Date.now(),
      status: 'pending',
      requestBody: { transaction: input },
    }

    await addAttempt(txId, attempt)

    try {
      const result = await createTransaction(config, input)
      await updateAttempt(txId, attemptId, {
        status: 'success',
        responseStatus: 200,
        responseBody: result,
      })
      return result
    } catch (err) {
      const status = err instanceof ApiRequestError ? err.status : undefined
      const errorMessage = err instanceof Error ? err.message : 'Unknown error'
      const responseBody = err instanceof ApiRequestError ? err.body : undefined
      await updateAttempt(txId, attemptId, {
        status: 'error',
        responseStatus: status,
        responseBody,
        errorMessage,
      })
      throw err
    }
  },
  scope: { id: 'create-transaction' },
  retry: 3,

  onMutate: async (input: CreateTransactionInput) => {
    const historyId = `tx-${Date.now()}`
    ;(input as CreateTransactionInput & { _historyId?: string })._historyId = historyId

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
