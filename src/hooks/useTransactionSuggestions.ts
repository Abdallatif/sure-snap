import { useMemo } from 'react'
import { useMutationState } from '@tanstack/react-query'
import type { Account, Category, CreateTransactionInput, Tag, Transaction } from '@/types'

export type SuggestionTransaction = Pick<Transaction, 'name' | 'amount' | 'currency'> & {
  account: Pick<Account, 'id'>
  category: Pick<Category, 'id' | 'name'> | null
  tags: Pick<Tag, 'id'>[]
}

export function useTransactionSuggestions(transactions: Transaction[], categories: Category[]) {
  const pending = useMutationState({
    filters: { mutationKey: ['transactions', 'create'], exact: true, status: 'pending' },
    select: ({ state }) => state.variables as CreateTransactionInput | undefined,
  })

  return useMemo(() => {
    if (pending.length === 0) return transactions

    const queued = pending.flatMap((input): SuggestionTransaction[] => {
      if (!input?.name) return []

      return [{
        name: input.name,
        amount: String(input.amount),
        currency: input.currency ?? '',
        account: { id: input.account_id },
        category: input.category_id
          ? categories.find(({ id }) => id === input.category_id) ?? { id: input.category_id, name: '' }
          : null,
        tags: (input.tag_ids ?? []).map((id) => ({ id })),
      }]
    })

    // Chips use the first capture with a given name for autofill.
    return [...queued.reverse(), ...transactions]
  }, [categories, pending, transactions])
}
