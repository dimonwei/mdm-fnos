import { useMemo } from "react"
import type { ListAnswer } from "@/lib/api"
import { categoryLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import { STATUS_FILTERS, tally, type StatusFilter, type ViewFilter } from "@/lib/view"

export interface CategoryRailProps {
  list: ListAnswer
  filter: ViewFilter
  onChange: (next: Partial<ViewFilter>) => void
}

/** 左侧栏：一张卡片，状态在前、分类在后，条目是一个个带圆角的小块。 */
export function CategoryRail({ list, filter, onChange }: CategoryRailProps) {
  // 一次遍历把全部角标数出来。分开数的话，每个角标都要扫一遍整张表。
  const counts = useMemo(() => tally(list), [list])

  return (
    // 窄屏没有地方放 180 像素的侧栏：收起，改用列表上方的横排筛选条。
    <aside className="panel scroll-thin hidden w-[180px] shrink-0 flex-col gap-0.5 overflow-y-auto p-1.5 md:flex">
      <GroupLabel>下载状态</GroupLabel>
      {STATUS_FILTERS.map((s) => (
        <RailItem
          key={s.key}
          active={filter.status === s.key && filter.category === "all"}
          // 「全部任务」不是一个真实状态，它是总数——别去 byStatus 里找，那里没有 "all" 这个键。
          count={s.key === "all" ? counts.total : (counts.byStatus[s.key] ?? 0)}
          onClick={() => onChange({ status: s.key as StatusFilter, category: "all" })}
        >
          {s.label}
        </RailItem>
      ))}

      <GroupLabel className="mt-1.5">分类</GroupLabel>
      <RailItem
        active={filter.category === "all"}
        count={counts.total}
        onClick={() => onChange({ status: "all", category: "all" })}
      >
        全部分类
      </RailItem>
      {list.categories.map((c) => (
        <RailItem
          key={c.key}
          active={filter.category === c.key}
          count={counts.byCategory[c.key] ?? 0}
          onClick={() => onChange({ status: "all", category: c.key })}
        >
          {categoryLabel(c.key, c.name)}
        </RailItem>
      ))}
    </aside>
  )
}

function GroupLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "px-2 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground",
        className
      )}
    >
      {children}
    </div>
  )
}

function RailItem({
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
        "flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none",
        // 触屏上这些条目就是主要入口，32 像素高手指容易点错行，放到 40。
        "[@media(pointer:coarse)]:h-10",
        "transition-colors",
        active
          ? "bg-primary font-medium text-primary-foreground shadow-xs"
          : "text-foreground/85 hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent"
      )}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <span
        className={cn(
          "tnum rounded-full px-1.5 text-[11px]",
          active ? "bg-primary-foreground/20 text-primary-foreground" : "text-muted-foreground"
        )}
      >
        {count}
      </span>
    </button>
  )
}
