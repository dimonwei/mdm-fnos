import { Fragment, useCallback, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import {
  ClipboardCopy,
  Copy,
  FolderSearch,
  Info,
  MoreHorizontal,
  Pause,
  Play,
  Trash2,
} from "lucide-react"
import { Checkbox } from "@/components/ui/checkbox"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { copyWithToast } from "@/lib/clipboard"
import { TaskDetailDialog } from "@/components/task-detail-dialog"
import { bytes, eta, fullTime, percent, speed, STATUS_LABEL } from "@/lib/format"
import { openInFileManager, showInFileDetails } from "@/lib/host"
import { folderToOpen } from "@/lib/paths"
import { cn } from "@/lib/utils"
import { useHostAvailable } from "@/hooks/use-host"
import { useNarrow } from "@/hooks/use-narrow"
import { useTouch } from "@/hooks/use-touch"
import { ROW_HEIGHT, ROW_HEIGHT_MOBILE } from "@/lib/view"
import type { DownloadItem } from "@/lib/api"

/**
 * 列宽：表头与行共用同一份，保证对齐。
 *
 * 具体数值写在 index.css 的 `.list-cols` 里，不在这里拼 Tailwind 断点类——
 * 踩过的坑：`md:grid-cols-[...]` 与 `min-[1000px]:grid-cols-[...]` 同时存在时，
 * Tailwind 把任意变体生成在 `md:` 之前，权重相同则 `md:` 恒赢，于是 1000 像素以上
 * 虽然多显示了两列，轨道却仍是五条，那两格被挤到第二行压在第一条任务上。
 *
 * 三档（详见 index.css 里的注释）：手机四列、中屏五列、宽屏七列。
 * 触屏（pointer: coarse）再多一条 26 像素的操作轨道，放宽在行尾的 ⋯ 按钮。
 * 状态列 80 是因为「解析种子里」五个字在 12 像素字号下要 60，加内边距是 76，
 * 再留 4 像素余量——原来正好卡在 76，改一个像素就截断。
 * 速度列 86、剩余时间列 92：1.6.11 收成 76 / 78 后，「13.4 MB/秒」「23 小时 59 分」
 * 这类值放不下会折成两行（1.6.21 量出来修回去，数字见 index.css）。
 */
const COLS = "list-cols"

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

  // 行高：手指点不中 28 像素的行，触屏与窄屏都换成 46。虚拟滚动的位置全靠它算，
  // 所以它必须和 lib/view 里的常量一致，不能在别处另写一套。
  //
  // 两个钩子必须**无条件各调一次**。写成 `useNarrow() || useTouch()` 会短路：
  // 窗口一旦变窄，`useTouch()` 就不执行了，钩子数量在两次渲染之间变化，
  // React 会在 areHookInputsEqual 里读到 undefined 直接抛错，整棵树连带卸载
  // （表现是「弹窗自己消失了」）。这类错误只在窗口从宽拖窄时才出现，
  // 不拖动就永远看不见。
  const narrow = useNarrow()
  const touch = useTouch()
  const rowH = narrow || touch ? ROW_HEIGHT_MOBILE : ROW_HEIGHT

  const total = props.rows.length
  const start = Math.max(0, Math.floor(scrollTop / rowH) - 6)
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / rowH) + 6)
  const visible = useMemo(() => props.rows.slice(start, end), [props.rows, start, end])

  const allSelected = total > 0 && props.selectedCount === total
  const someSelected = props.selectedCount > 0 && !allSelected

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 列表本体。表头放在这里面做吸顶，不再放外面——见下面 sticky 那段的说明。 */}
      <div
        ref={resize}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="scroll-thin relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-card"
      >
        {/* 表头：和行一样左右各留 4px，行高亮才有卡片感又不会错位。
            加 data-list-head 是给自检用的：表头没有 role="row"（那是数据行的标记，
            加在这里会把「行数」数错），只能靠这个属性把它挑出来。

            ★ 为什么必须放在滚动容器**里面**做 sticky：
            表头原先在滚动容器外面当兄弟节点，而数据行在里面。只要列表能滚，
            滚动条就占掉 10 像素（.scroll-thin 把 ::-webkit-scrollbar 宽度定成 10），
            行所在的可用宽度就比表头少 10——于是所有列横向错开 10 像素，
            有任务的机器上一直是歪的，任务少到不用滚动时又看不出来。
            放进同一个容器，两者天然同宽，这类错位从根上不会再有。 */}
        <div
          data-list-head=""
          className={cn(
            COLS,
            // 触屏上表头也跟着加高：里面的「全选」是个要点的控件，28 像素高的条
            // 手指很难对准，加高到 36 才有余量。用任意变体写，不依赖 Tailwind 是否
            // 内置 pointer-coarse 变体——那东西在旧版本里会静默失效。
            "sticky top-0 z-10 mx-1 grid h-7 shrink-0 items-center bg-card text-[11px] font-medium text-muted-foreground [@media(pointer:coarse)]:h-9"
          )}
        >
          <div className="touch-hit flex justify-center">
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
          <div className="hidden px-2 text-right min-[1000px]:block">速度</div>
          <div className="hidden px-2 text-right min-[1000px]:block">剩余时间</div>
          <div className="px-2">状态</div>
          {/* 触屏上多出来的「操作」列，表头留空；桌面上不显示，也不占轨道。 */}
          <div data-col="action" className="hidden [@media(pointer:coarse)]:block" aria-hidden />
        </div>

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

/**
 * 行内菜单的一条命令。
 *
 * 右键菜单和触屏的 ⋯ 菜单共用这一份。以前六个操作只长在右键菜单里，平板唤不出来
 * 就等于没有；如果为了补入口再抄一份，以后改文案必然漏掉其中一处。
 */
interface RowCommand {
  key: string
  label: string
  icon: ReactNode
  disabled?: boolean
  destructive?: boolean
  /** 在这条前面补一条分隔线。 */
  sep?: boolean
  run: () => void
}

/**
 * 菜单正文。`kind` 只决定用哪一套 Radix 原语：两套的 prop 名和语义一样，
 * 一个是右键菜单的、一个是下拉菜单的。
 */
function RowMenuBody({
  kind,
  head,
  commands,
  readOnly,
}: {
  kind: "context" | "dropdown"
  head: string
  commands: RowCommand[]
  readOnly: boolean
}) {
  const Item = (kind === "context" ? ContextMenuItem : DropdownMenuItem) as unknown as typeof ContextMenuItem
  const Sep = (kind === "context" ? ContextMenuSeparator : DropdownMenuSeparator) as unknown as typeof ContextMenuSeparator
  const Label = (kind === "context" ? ContextMenuLabel : DropdownMenuLabel) as unknown as typeof ContextMenuLabel

  return (
    <>
      {/* 这里是「什么时候加的」，一律写成完整的年月日时分秒。
          引擎给的是 `Dec 08 23:52:27 2026`，以前认不出来就截成半截英文，年份还丢了。 */}
      <Label className="text-[11.5px] font-normal text-muted-foreground">{head}</Label>
      <Sep />
      {commands.map((c) => (
        <Fragment key={c.key}>
          {c.sep && <Sep />}
          <Item
            disabled={c.disabled}
            variant={c.destructive ? "destructive" : "default"}
            onSelect={c.run}
          >
            {c.icon}
            {c.label}
          </Item>
        </Fragment>
      ))}
      {/* 只读态：说清楚这几项为什么是灰的。 */}
      {readOnly && (
        <>
          <Sep />
          <Label className="text-[11px] font-normal text-muted-foreground">
            当前账号不是管理员，只能查看，不能删除任务
          </Label>
        </>
      )}
    </>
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

  const head = lookup ? "磁力链接" : fullTime(item.added) || "下载任务"
  const commands: RowCommand[] = []

  if (lookup) {
    commands.push({
      key: "copy-magnet",
      label: "复制磁力链接",
      icon: <Copy />,
      run: () => void copyWithToast(item.url, "磁力链接已复制"),
    })
    commands.push({
      key: "remove",
      label: looking ? "不等了，放弃这一条" : "从列表移除",
      icon: <Trash2 />,
      sep: true,
      disabled: readOnly,
      run: () => onAction("remove", [item.id]),
    })
  } else {
    commands.push(
      running
        ? {
            key: "pause",
            label: "暂停",
            icon: <Pause />,
            run: () => onAction("pause", [item.id]),
          }
        : {
            key: "start",
            label: "继续",
            icon: <Play />,
            disabled: done,
            run: () => onAction("start", [item.id]),
          }
    )
    commands.push({
      key: "copy-url",
      label: "复制下载地址",
      icon: <Copy />,
      sep: true,
      run: () => void copyWithToast(item.url, "下载地址已复制"),
    })
    commands.push({
      key: "copy-path",
      // 这里是「复制」，不是「打开文件夹」：原来的文件夹图标会让人以为点了会跳转。
      label: "复制保存路径",
      icon: <ClipboardCopy />,
      run: () => void copyWithToast(item.path, "保存路径已复制"),
    })
    // 详细情况：任何任务、任何状态都能看。进行中看连接线程，结束后看这条任务自己的
    // 数据（下载地址、添加时间、完成时间）。以前这项只对种子任务开放，直链任务
    // 连个看地址的地方都没有。
    commands.push({
      key: "detail",
      label: "详细情况",
      icon: <Info />,
      sep: true,
      run: () => onDetail(item),
    })
    // 宿主里才有的两项：跳到飞牛文件管理器定位，或看这文件的元数据/权限。
    if (hostReady) {
      commands.push({
        key: "folder",
        label: "打开所在文件夹",
        icon: <FolderSearch />,
        sep: true,
        run: () => void openInFileManager(folderToOpen(item)),
      })
      commands.push({
        key: "file-info",
        label: "在飞牛里看文件属性",
        icon: <Info />,
        disabled: !done,
        run: () => void showInFileDetails(item.path),
      })
    }
    commands.push({
      key: "remove",
      label: "从列表移除",
      icon: <Trash2 />,
      sep: true,
      disabled: readOnly,
      run: () => onAction("remove", [item.id]),
    })
    commands.push({
      key: "delete",
      label: "删除任务和文件",
      icon: <Trash2 />,
      destructive: true,
      disabled: readOnly,
      run: () => onAction("delete", [item.id]),
    })
  }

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
            // touch-manipulation 是给双击用的：没有它，行上的双击既触发「暂停/继续」，
            // 又触发浏览器的双击放大，两件事一起来。这个值只关掉双击缩放，
            // 滚动和长按都不受影响，也不像 user-scalable=no 那样把用户手动缩放一起禁了。
            "touch-manipulation hover:bg-accent/70",
            selected && "bg-accent text-accent-foreground hover:bg-accent"
          )}
        >
          <div className="touch-hit flex justify-center" onClick={(e) => e.stopPropagation()}>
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

          {/* 速度与剩余时间不许折行：窄列 + 可断行点（「MB/」和「秒」之间浏览器肯断），
              一宽就折成两行。列宽已在 index.css 按实测放宽，这里再加一道 nowrap 兜底。 */}
          <div className="tnum hidden px-2 text-right text-[12px] whitespace-nowrap text-muted-foreground min-[1000px]:block">
            {running ? speed(item.speed) : ""}
          </div>

          <div className="tnum hidden px-2 text-right text-[12px] whitespace-nowrap text-muted-foreground min-[1000px]:block">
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

          {/* 触屏上的「⋯」：桌面右键就是入口，手指没有右键——iPad Safari 在普通区块上
              长按根本不派发 contextmenu，那六个操作在平板上等于不存在。这一格只在
              pointer: coarse 下出现（index.css 里多一条 26 像素的轨道），桌面上是
              display:none，不占宽度。点按时不冒泡到行上，免得顺带把行选中、或者
              点两下把任务暂停了。 */}
          <div
            data-col="action"
            className="hidden justify-center [@media(pointer:coarse)]:flex"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`${item.file || "未命名任务"}的操作菜单`}
                  className="touch-hit flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <RowMenuBody kind="dropdown" head={head} commands={commands} readOnly={readOnly} />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent className="w-56">
        <RowMenuBody kind="context" head={head} commands={commands} readOnly={readOnly} />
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
