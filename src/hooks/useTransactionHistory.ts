import { useCallback, useEffect, useState } from 'react'
import { getHistory, clearHistory, invalidateCache } from '@/lib/transactionHistory'
import type { TransactionHistoryEntry } from '@/lib/transactionHistory'

function readHistory() {
  invalidateCache()
  return getHistory()
}

export function useTransactionHistory() {
  const [entries, setEntries] = useState<TransactionHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    const data = await readHistory()
    setEntries([...data])
    setLoading(false)
  }, [])

  useEffect(() => {
    let active = true
    void readHistory().then((data) => {
      if (active) {
        setEntries([...data])
        setLoading(false)
      }
    })
    return () => { active = false }
  }, [])

  const clear = useCallback(async () => {
    await clearHistory()
    setEntries([])
  }, [])

  return { entries, loading, refresh, clear }
}
