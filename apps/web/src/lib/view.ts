import type { DownloadItem, ListAnswer } from "@/lib/api"

/** 一行的高度（像素）。虚拟滚动按这个值算位置，改了行高必须同步这里。 */
export const ROW_HEIGHT = 28

/**
 * 手指点按时的行高。
 * 28 像素是给鼠标用的：指针能精确点到。手指点不到，至少要有 44，
 * 所以触屏与窄屏单独给一档，由列表在运行时切换。
 */
export const ROW_HEIGHT_MOBILE = 46

/**
 * 窄屏断点：与 Tailwind 的 md 保持一致（768px）。
 * 只用来决定「侧栏收不收、列减到几列」——**别拿它判断"是不是手指点"**，
 * 平板竖屏正好 768 宽，宽度够但用触屏，两件事不等价（见 TOUCH_QUERY）。
 */
export const NARROW_QUERY = "(max-width: 767px)"

/**
 * 主输入是手指。
 *
 * 这里必须是 `pointer`（主输入设备）而不是 `any-pointer`（有没有触屏）：
 * 带触摸屏的笔记本主输入仍是鼠标，不该被降密度；平板即使接了键盘，
 * 主输入也还是手指，就该给大行高。这是「点得中」这件事的真正判据，
 * 宽度只是它的一个粗糙代理——平板竖屏 768 宽用桌面列宽时，行高还是 28，
 * 手指就是点不中。之前正是漏了这一条。
 */
export const TOUCH_QUERY = "(pointer: coarse)"

/**
 * 完整列宽表的起点：1000 像素。
 *
 * 为什么不是 Tailwind 默认的 lg（1024）：飞牛窗口的基准尺寸是 **1008×509**，
 * 也就是说桌面本体就落在 1024 以下。要写成 1024，桌面窗口上「速度」与「剩余时间」
 * 两列会直接被砍掉——这不是平板优化，是把桌面改坏了（自检当场就崩了）。
 * 所以取 1000：桌面（≥1008）拿满七列，768–999 走精简五列。
 *
 * 这个数只出现在 `index.css` 的 `.list-cols` 里（`@media (min-width: 1000px)`）。
 * 这里原先还导出一个 `FULL_QUERY = "(min-width: 1000px)"` 常量，但全仓没有任何
 * 地方引用它——留着只会让人以为它是唯一来源，改这里就能生效。要改断点，去改 CSS。
 */

/** 状态筛选项：all 之外都是引擎的状态名。 */
export type StatusFilter = "all" | "Downloading" | "Queued" | "Stopped" | "Complete" | "Error"

export const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "全部任务" },
  { key: "Downloading", label: "正在下载" },
  { key: "Queued", label: "排队中" },
  { key: "Stopped", label: "已停止" },
  { key: "Complete", label: "已完成" },
  { key: "Error", label: "出错" },
]

export interface ViewFilter {
  status: StatusFilter
  category: string
  search: string
}

/** 按当前筛选条件过滤并排序（新加的在前）。 */
export function applyFilter(list: ListAnswer, filter: ViewFilter): DownloadItem[] {
  const search = filter.search.trim().toLowerCase()
  const rows = list.downloads.filter((d) => {
    if (filter.status !== "all" && d.status !== filter.status) return false
    if (filter.category !== "all" && d.category !== filter.category) return false
    if (search !== "") {
      return d.file.toLowerCase().includes(search) || d.url.toLowerCase().includes(search)
    }
    return true
  })
  // 引擎给的顺序不定，按添加顺序倒排（id 越大越新）最符合直觉。
  rows.sort((a, b) => b.id - a.id)
  return rows
}

/** 侧栏角标要的一整份数字。 */
export interface Tally {
  total: number
  /** 按状态数：键是引擎给的状态名。 */
  byStatus: Record<string, number>
  /** 按分类数：键是分类 key。 */
  byCategory: Record<string, number>
}

/**
 * 一次遍历把侧栏所有角标数出来。
 *
 * 原来是每个角标各调一次 `countOf`：六个状态项就是六次「过滤 + 排序」，
 * 再加每个分类一次 `filter`。任务上千条时，光画个侧栏就要做十几次全表扫描，
 * 而排序那一步对「数个数」这件事完全没用——纯浪费。
 *
 * 这里一趟数完，O(n)，跟分类多少、状态多少都无关。
 * 语义与原来一致：状态角标不按分类筛，分类角标不按状态筛。
 */
export function tally(list: ListAnswer): Tally {
  const byStatus: Record<string, number> = {}
  const byCategory: Record<string, number> = {}
  for (const d of list.downloads) {
    byStatus[d.status] = (byStatus[d.status] ?? 0) + 1
    byCategory[d.category] = (byCategory[d.category] ?? 0) + 1
  }
  return { total: list.downloads.length, byStatus, byCategory }
}

/** 正在下载的条数。 */
export function activeCount(list: ListAnswer): number {
  return list.downloads.filter((d) => d.status === "Downloading").length
}

/** 主队列：引擎的队列列表里第一个。 */
export function mainQueue(list: ListAnswer) {
  return list.queues[0] ?? null
}
