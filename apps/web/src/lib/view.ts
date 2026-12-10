import type { DownloadItem, ListAnswer } from "@/lib/api"

/** 一行的高度（像素）。虚拟滚动按这个值算位置，改了行高必须同步这里。 */
export const ROW_HEIGHT = 28

/**
 * 窄屏（手机）的行高。
 * 28 像素是给鼠标用的：指针能精确点到。手指点不到，至少要有 44，
 * 所以窄屏单独给一档，由列表按媒体查询在运行时切换。
 */
export const ROW_HEIGHT_MOBILE = 46

/** 窄屏断点：与 Tailwind 的 md 保持一致（768px）。 */
export const NARROW_QUERY = "(max-width: 767px)"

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
