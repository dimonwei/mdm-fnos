import { useMemo } from "react"
import type { ListAnswer } from "@/lib/api"
import { categoryLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import { STATUS_FILTERS, tally, type StatusFilter, type ViewFilter } from "@/lib/view"

export interface MobileFiltersProps {
  list: ListAnswer
  filter: ViewFilter
  onChange: (next: Partial<ViewFilter>) => void
}

/**
 * 窄屏的筛选条：横着排一行可滑动的胶囊，替掉左侧栏。
 * 侧栏在 390 像素宽的屏幕上要占掉一半，收起来才看得见列表。
 */
export function MobileFilters({ list, filter, onChange }: MobileFiltersProps) {
  const counts = useMemo(() => tally(list), [list])

  return (
    <div className="scroll-thin flex shrink-0 gap-2 overflow-x-auto border-b px-2.5 py-2 md:hidden">
      {STATUS_FILTERS.map((s) => {
        const active = filter.status === s.key && filter.category === "all"
        const count = s.key === "all" ? counts.total : (counts.byStatus[s.key] ?? 0)
        return (
          <Chip
            key={s.key}
            active={active}
            count={count}
            onClick={() => onChange({ status: s.key as StatusFilter, category: "all" })}
          >
            {s.label}
          </Chip>
        )
      })}

      <span className="mx-0.5 w-px shrink-0 self-stretch bg-border" aria-hidden="true" />

      <Chip
        active={filter.category === "all"}
        count={counts.total}
        onClick={() => onChange({ status: "all", category: "all" })}
      >
        全部分类
      </Chip>
      {list.categories.map((c) => (
        <Chip
          key={c.key}
          active={filter.category === c.key}
          count={counts.byCategory[c.key] ?? 0}
          onClick={() => onChange({ status: "all", category: c.key })}
        >
          {categoryLabel(c.key, c.name)}
        </Chip>
      ))}
    </div>
  )
}

function Chip({
  active,
  count,
  onClick,
  children,
}: {
  active: boolean
  count: number
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] whitespace-nowrap outline-none",
        // 这一条本身只在窄屏出现，但窄屏也分鼠标与手指：用平板竖屏时它是主入口，给到 40。
        "[@media(pointer:coarse)]:h-10",
        "transition-colors",
        active
          ? "border-primary bg-primary font-medium text-primary-foreground"
          : "border-border text-foreground/80 active:bg-accent"
      )}
    >
      {children}
      <span className={cn("tnum text-[11px]", active ? "opacity-80" : "text-muted-foreground")}>
        {count}
      </span>
    </button>
  )
}
