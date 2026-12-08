import { useState, type CSSProperties } from 'react'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import { LucideIcon } from '../LucideIcon'
import type { CategoryDetail } from '@/types'

interface CategoryPickerProps {
  categories: CategoryDetail[]
  selectedCategoryId: string | null
  onSelect: (categoryId: string, categoryName: string) => void
}

export function CategoryPicker({
  categories,
  selectedCategoryId,
  onSelect,
}: CategoryPickerProps) {
  const [expanded, setExpanded] = useState(!selectedCategoryId)
  const [previousCategoryId, setPreviousCategoryId] = useState(selectedCategoryId)

  if (previousCategoryId !== selectedCategoryId) {
    setPreviousCategoryId(selectedCategoryId)
    if (selectedCategoryId) setExpanded(false)
  }

  const selectedCategory = categories.find((c) => c.id === selectedCategoryId)

  if (!expanded && selectedCategoryId) {
    return (
      <Button
        variant="outline"
        onClick={() => setExpanded(true)}
        size="category-summary"
        className="flex w-full justify-start"
      >
        <Badge variant="secondary" size="sm">
          {selectedCategory?.icon && (
            <LucideIcon
              name={selectedCategory.icon}
              className="me-1 size-4 text-(color:--category-color)"
              style={{ '--category-color': selectedCategory.color } as CSSProperties}
            />
          )}
          {selectedCategory?.name}
        </Badge>
      </Button>
    )
  }

  return (
    <div className="grid max-h-50 grid-cols-2 gap-2 overflow-y-auto">
      {categories.map((category) => (
        <Button
          key={category.id}
          variant="outline"
          onClick={() => {
            onSelect(category.id, category.name)
            setExpanded(false)
          }}
          size="category-tile"
          selected={category.id === selectedCategoryId}
          className="flex flex-col items-center"
        >
          {category.icon && (
            <LucideIcon
              name={category.icon}
              className="size-7 text-(color:--category-color)"
              style={{ '--category-color': category.color } as CSSProperties}
            />
          )}
          <span className="w-full text-center line-clamp-1">{category.name}</span>
        </Button>
      ))}
    </div>
  )
}
