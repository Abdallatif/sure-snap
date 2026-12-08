import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import { LucideIcon } from '../LucideIcon'
import { useSettings } from '@/context/useSettings'
import { getAccountIcon } from '@/lib/accountIcons'
import type { AccountDetail } from '@/types'

interface AccountSelectorProps {
  accounts: AccountDetail[]
  enabledAccountIds: string[]
  selectedAccountId: string | null
  disabledAccountId?: string | null
  onSelect: (accountId: string) => void
}

export function AccountSelector({
  accounts,
  enabledAccountIds,
  selectedAccountId,
  disabledAccountId,
  onSelect,
}: AccountSelectorProps) {
  const { t } = useTranslation()
  const { accountIconsView, accountIcons } = useSettings()

  const enabledAccounts = accounts.filter((a) =>
    enabledAccountIds.includes(a.id),
  )

  if (enabledAccounts.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('capture.noAccounts')}
      </p>
    )
  }

  if (accountIconsView) {
    return (
      <div className="flex justify-center gap-2 overflow-x-auto pb-2">
        {enabledAccounts.map((account) => {
          const isSelected = account.id === selectedAccountId
          const isDisabled = account.id === disabledAccountId
          return (
            <Button
              key={account.id}
              variant="outline"
              disabled={isDisabled}
              onClick={() => onSelect(account.id)}
              size="account-icon"
              selected={isSelected}
              dimmed={isDisabled}
              className="relative"
            >
              <LucideIcon
                name={getAccountIcon(account, accountIcons)}
                className="size-6"
              />
              <Badge
                variant="secondary"
                size="currency"
                selected={isSelected}
                className="absolute -bottom-1.5 start-1/2 -translate-x-1/2 rtl:translate-x-1/2"
              >
                {account.currency}
              </Badge>
            </Button>
          )
        })}
      </div>
    )
  }

  return (
    <div className="grid grid-cols-2 gap-2">
      {enabledAccounts.map((account) => {
        const isDisabled = account.id === disabledAccountId
        return (
        <Button
          key={account.id}
          variant="outline"
          disabled={isDisabled}
          onClick={() => onSelect(account.id)}
          size="account-tile"
          selected={account.id === selectedAccountId}
          dimmed={isDisabled}
          className="flex flex-col items-center justify-center"
        >
          <span className="text-sm font-medium">{account.name}</span>
          <span className="text-xs text-muted-foreground">
            {account.currency}
          </span>
        </Button>
        )
      })}
    </div>
  )
}
