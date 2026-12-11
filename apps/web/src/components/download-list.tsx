import { useCallback, useMemo, useRef, useState } from "react"
import { ClipboardCopy, Copy, FolderSearch, Info, Pause, Play, Trash2 } from "lucide-react"
import { Checkbox } from "@/components/ui/checkbox"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { copyWithToast } from "@/lib/clipboard"
import { TaskDetailDialog } from "@/components/task-detail-dialog"
import { bytes, eta, fullTime, percent, speed, STATUS_LABEL } from "@/lib/format"
import { openInFileManager, showInFileDetails } from "@/lib/host"
import { folderToOpen } from "@/lib/paths"
import { cn } from "@/lib/utils"
import { useHostAvailable } from "@/hooks/use-host"
import { useNarrow } from "@/hooks/use-narrow"
import { ROW_HEIGHT, ROW_HEIGHT_MOBILE } from "@/lib/view"
import type { DownloadItem } from "@/lib/api"

/**
 * 列宽：表头与行共用同一份，保证对齐。
 * 窄屏只留四列（勾选、名称、进度、状态）：大小/速度/剩余时间在 390 像素上
 * 每列都挤成两三个字，反而看不清，干脆不显示——进度条上也已经有百分比了。
 */
const COLS =
  "grid-cols-[24px_minmax(0,1fr)_54px_64px] md:grid-cols-[26px_minmax(0,1fr)_86px_140px_88px_84px_64px]"

export interface DownloadListProps {
  rows: DownloadItem[]
  /** 选中项做成集合：每一行都要问"我选没选中"，用数组就是"行数 × 选中数"次比较。 */
  selected: ReadonlySet<number>
  /** 选中条数。集合没有长度可读，单独给一个，省得每行都算。 */
  selectedCount: number
  /** 非管理员：删除类菜单项禁用并说明原因。 */
  readOnly: boolean
  onSelect: (id: number, mode: "single" | "toggle" | "range") => void
  onSelectAll: (all: boolean) => void
  onAction: (action: "pause" | "start" | "remove" | "delete", ids: number[]) => void
  onAdd: () => void
  /** 引擎连不上时的提示，列表保留上一次内容。 */
  offline: string | null
  /** 库里总共有多少条（未筛选）。用来区分“真没有任务”和“筛选后没结果”。 */
  totalAll: number
  /** 当前是否带了筛选条件。 */
  filtering: boolean
  onClearFilter: () => void
}

/** 列表：表头固定，内容是虚拟滚动，只渲染屏幕内的行。 */
export function DownloadList(props: DownloadListProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(0)
  // 飞牛宿主在不在：在才有「打开所在文件夹」这类跳转，没有就别给点了没反应的按钮。
  const hostReady = useHostAvailable()
  // 正在看详细情况的任务；null 表示弹窗关着。
  const [detailItem, setDetailItem] = useState<DownloadItem | null>(null)
  // 弹窗里存的只是点开那一刻的快照，任务还在跑的话数字会冻住。
  // 每次都从最新列表里按编号取一遍，取不到（比如刚好被筛掉）才退回快照。
  const liveDetail = useMemo(() => {
    if (!detailItem) return null
    return props.rows.find((d) => d.id === detailItem.id) ?? detailItem
  }, [detailItem, props.rows])

  // 容器高度变了才重算可见行数（窗口缩放、面板折叠）。
  const resize = useCallback((node: HTMLDivElement | null) => {
    scrollerRef.current = node
    if (!node) return
    const ro = new ResizeObserver(() => setViewH(node.clientHeight))
    ro.observe(node)
    setViewH(node.clientHeight)
    return () => ro.disconnect()
  }, [])

  // 窄屏行高：手指点不中 28 像素的行，窄屏换成 46。虚拟滚动的位置全靠它算。
  // 判断口径和 Tailwind 的 md 断点走同一个常量，不各写一套。
  const rowH = useNarrow() ? ROW_HEIGHT_MOBILE : ROW_HEIGHT

  const total = props.rows.length
  const start = Math.max(0, Math.floor(scrollTop / rowH) - 6)
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / rowH) + 6)
  const visible = useMemo(() => props.rows.slice(start, end), [props.rows, start, end])

  const allSelected = total > 0 && props.selectedCount === total
  const someSelected = props.selectedCount > 0 && !allSelected

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 表头：和行一样左右各留 4px，行高亮才有卡片感又不会错位 */}
      <div
        className={cn(
          COLS,
          "mx-1 grid h-7 shrink-0 items-center text-[11px] font-medium text-muted-foreground"
        )}
      >
        <div className="flex justify-center">
          <Checkbox
            checked={allSelected ? true : someSelected ? "indeterminate" : false}
            onCheckedChange={(v) => props.onSelectAll(v === true)}
            aria-label="全选"
            className="size-3.5 rounded-[3px]"
          />
        </div>
        <div className="truncate px-2">名称</div>
        <div className="hidden px-2 text-right md:block">大小</div>
        <div className="px-2">进度</div>
        <div className="hidden px-2 text-right md:block">速度</div>
        <div className="hidden px-2 text-right md:block">剩余时间</div>
        <div className="px-2">状态</div>
      </div>

      {/* 列表本体 */}
      <div
        ref={resize}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="scroll-thin relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-card"
      >
        {total === 0 ? (
          <EmptyState
            offline={props.offline}
            onAdd={props.onAdd}
            totalAll={props.totalAll}
            filtering={props.filtering}
            onClearFilter={props.onClearFilter}
          />
        ) : (
          <div style={{ height: total * rowH }} className="relative w-full">
            {visible.map((d, i) => (
              <Row
                key={d.id}
                item={d}
                rowH={rowH}
                top={(start + i) * rowH}
                selected={props.selected.has(d.id)}
                hostReady={hostReady}
                readOnly={props.readOnly}
                onSelect={props.onSelect}
                onAction={props.onAction}
                onDetail={setDetailItem}
              />
            ))}
          </div>
        )}
      </div>

      <TaskDetailDialog item={liveDetail} onClose={() => setDetailItem(null)} />
    </div>
  )
}

function Row({
  item,
  top,
  rowH,
  selected,
  hostReady,
  readOnly,
  onSelect,
  onAction,
  onDetail,
}: {
  item: DownloadItem
  top: number
  /** 当前断点下的行高（窄屏 46，桌面 28）。 */
  rowH: number
  selected: boolean
  /** 飞牛宿主可用：只有宿主里才能跳到文件管理器/文件详情。 */
  hostReady: boolean
  /** 非管理员：删除/移除类菜单项禁用。 */
  readOnly: boolean
  onSelect: DownloadListProps["onSelect"]
  onAction: DownloadListProps["onAction"]
  /** 打开这条任务的详细情况。 */
  onDetail: (item: DownloadItem) => void
}) {
  const pct = percent(item.downloaded, item.size)
  const done = item.status === "Complete"
  const running = item.status === "Downloading"
  // 磁力链接还在取种子信息（或者取失败了）：引擎里还没有这条任务，能做的只有等或放弃。
  const looking = item.status === "Lookup"
  const lookupFailed = item.status === "LookupFailed"
  const lookup = looking || lookupFailed

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="row"
          aria-selected={selected}
          onClick={(e) => {
            const mode = e.ctrlKey || e.metaKey ? "toggle" : e.shiftKey ? "range" : "single"
            onSelect(item.id, mode)
          }}
          onDoubleClick={() => {
            if (lookup) return
            if (running) onAction("pause", [item.id])
            else if (!done) onAction("start", [item.id])
          }}
          style={{ top, height: rowH }}
          className={cn(
            COLS,
            "absolute right-1 left-1 grid cursor-default items-center rounded-lg text-[13px] select-none",
            "hover:bg-accent/70",
            selected && "bg-accent text-accent-foreground hover:bg-accent"
          )}
        >
          <div className="flex justify-center" onClick={(e) => e.stopPropagation()}>
            <Checkbox
              checked={selected}
              onCheckedChange={() => onSelect(item.id, "toggle")}
              aria-label={`选择 ${item.file}`}
              className="size-3.5 rounded-[3px]"
            />
          </div>

          <div className="flex min-w-0 items-center gap-1.5 px-2">
            <span
              className={cn(
                "min-w-0 truncate",
                done ? "text-muted-foreground" : "text-foreground",
                item.status === "Error" && "text-destructive"
              )}
              title={item.error ? `${item.file}\n${item.error}` : item.file}
            >
              {item.file || "（未命名）"}
            </span>
          </div>

          <div className="tnum hidden px-2 text-right text-[12px] text-muted-foreground md:block">
            {bytes(item.size)}
          </div>

          <div className="flex items-center gap-2 px-2">
            {lookup ? (
              <>
                {/* 没有进度可言：给一条走动的条，表示"在办，但还没结果"。窄屏没地方放条，给两个字。 */}
                <div className="hidden h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted md:block">
                  <div
                    className={cn(
                      "h-full w-1/3 rounded-full",
                      lookupFailed ? "bg-destructive/40" : "animate-pulse bg-primary/60"
                    )}
                  />
                </div>
                <span
                  className={cn(
                    "text-[11px] md:hidden",
                    lookupFailed ? "text-destructive" : "text-muted-foreground"
                  )}
                >
                  {lookupFailed ? "失败" : "解析中"}
                </span>
              </>
            ) : (
              <>
                <div className="hidden h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted md:block">
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width] duration-300",
                      done ? "bg-muted-foreground/50" : "bg-primary"
                    )}
                    style={{ width: `${pct ?? 0}%` }}
                  />
                </div>
                <span className="tnum w-8 shrink-0 text-right text-[11px] text-muted-foreground">
                  {pct === null ? "" : `${Math.floor(pct)}%`}
                </span>
              </>
            )}
          </div>

          <div className="tnum hidden px-2 text-right text-[12px] text-muted-foreground md:block">
            {running ? speed(item.speed) : ""}
          </div>

          <div className="tnum hidden px-2 text-right text-[12px] text-muted-foreground md:block">
            {running ? eta(item.left, item.speed) : ""}
          </div>

          <div
            className={cn(
              "truncate px-2 text-[12px]",
              item.status === "Error" || lookupFailed
                ? "text-destructive"
                : running
                  ? "text-foreground"
                  : "text-muted-foreground"
            )}
          >
            {STATUS_LABEL[item.status] ?? item.status}
          </div>
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent className="w-56">
        {/* 这里是「什么时候加的」，一律写成完整的年月日时分秒。
            引擎给的是 `Dec 08 23:52:27 2026`，以前认不出来就截成半截英文，年份还丢了。 */}
        <ContextMenuLabel className="text-[11.5px] font-normal text-muted-foreground">
          {lookup ? "磁力链接" : fullTime(item.added) || "下载任务"}
        </ContextMenuLabel>
        <ContextMenuSeparator />

        {lookup ? (
          <>
            <ContextMenuItem onSelect={() => void copyWithToast(item.url, "磁力链接已复制")}>
              <Copy />
              复制磁力链接
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={readOnly} onSelect={() => onAction("remove", [item.id])}>
              <Trash2 />
              {looking ? "不等了，放弃这一条" : "从列表移除"}
            </ContextMenuItem>
          </>
        ) : (
          <>
            {running ? (
              <ContextMenuItem onSelect={() => onAction("pause", [item.id])}>
                <Pause />
                暂停
              </ContextMenuItem>
            ) : (
              <ContextMenuItem disabled={done} onSelect={() => onAction("start", [item.id])}>
                <Play />
                继续
              </ContextMenuItem>
            )}

            <ContextMenuSeparator />

            <ContextMenuItem onSelect={() => void copyWithToast(item.url, "下载地址已复制")}>
              <Copy />
              复制下载地址
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copyWithToast(item.path, "保存路径已复制")}>
              {/* 这里是「复制」，不是「打开文件夹」：原来的文件夹图标会让人以为点了会跳转。 */}
              <ClipboardCopy />
              复制保存路径
            </ContextMenuItem>

            {/* 详细情况：任何任务、任何状态都能看。进行中看连接线程，结束后看这条任务
                自己的数据（下载地址、添加时间、完成时间）。以前这项只对种子任务开放，
                直链任务连个看地址的地方都没有。 */}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onDetail(item)}>
              <Info />
              详细情况
            </ContextMenuItem>

            {/* 宿主里才有的两项：跳到飞牛文件管理器定位，或看这文件的元数据/权限。 */}
            {hostReady && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void openInFileManager(folderToOpen(item))}>
                  <FolderSearch />
                  打开所在文件夹
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={!done}
                  onSelect={() => void showInFileDetails(item.path)}
                >
                  <Info />
                  在飞牛里看文件属性
                </ContextMenuItem>
              </>
            )}

            <ContextMenuSeparator />

            <ContextMenuItem disabled={readOnly} onSelect={() => onAction("remove", [item.id])}>
              <Trash2 />
              从列表移除
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              disabled={readOnly}
              onSelect={() => onAction("delete", [item.id])}
            >
              <Trash2 />
              删除任务和文件
            </ContextMenuItem>
          </>
        )}

        {/* 只读态：说明这两项为什么禁用。 */}
        {readOnly && (
          <>
            <ContextMenuSeparator />
            <ContextMenuLabel className="text-[11px] font-normal text-muted-foreground">
              当前账号不是管理员，只能查看，不能删除任务
            </ContextMenuLabel>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

function EmptyState({
  offline,
  onAdd,
  totalAll,
  filtering,
  onClearFilter,
}: {
  offline: string | null
  onAdd: () => void
  totalAll: number
  filtering: boolean
  onClearFilter: () => void
}) {
  // 分清连不上、被筛掉、真没有三种情况，避免误报「还没有下载任务」。
  if (offline) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <p className="text-[13px]">正在连接下载引擎…</p>
        <p className="max-w-md px-6 text-center text-[12px] text-muted-foreground/70">
          {offline}
        </p>
      </div>
    )
  }

  if (totalAll > 0 && filtering) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <p className="text-[13px]">
          当前筛选条件下没有任务（共有 {totalAll} 个）
        </p>
        <button
          type="button"
          onClick={onClearFilter}
          className="text-[13px] text-primary underline-offset-4 hover:underline"
        >
          显示全部任务
        </button>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
      <p className="text-[13px]">还没有下载任务</p>
      <button
        type="button"
        onClick={onAdd}
        className="text-[13px] text-primary underline-offset-4 hover:underline"
      >
        添加一个下载
      </button>
    </div>
  )
}
