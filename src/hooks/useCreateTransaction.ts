import { useMutation } from '@tanstack/react-query'
import type { CreateTransactionInput, Transaction } from '@/types'

export function useCreateTransaction() {
  return useMutation<
    Transaction,
    Error,
    CreateTransactionInput
  >({
    mutationKey: ['transactions', 'create'],
  })
}
