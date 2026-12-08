import { createContext, useContext } from 'react'

export interface Settings {
  backendUrl: string
  apiToken: string
  language: 'en' | 'ar'
  enabledAccountIds: string[]
  lastUsedAccountId: string | null
  currencies: string[]
  showTags: boolean
  showNotes: boolean
  sortCategoriesByUsage: boolean
  transactionsPerPage: number
  accountIconsView: boolean
  accountIcons: Record<string, string>
}

export interface SettingsContextValue extends Settings {
  isConfigured: boolean
  updateSettings: (patch: Partial<Settings>) => void
}

export const SettingsContext = createContext<SettingsContextValue | null>(null)

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext)
  if (!ctx) {
    throw new Error('useSettings must be used within a SettingsProvider')
  }
  return ctx
}
