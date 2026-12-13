import { Pause, Play, Plus, RefreshCw, Search, Settings, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export interface ToolbarProps {
  selected: number[]
  /** 主队列是否在跑：决定"暂停全部/继续全部"显示哪个。 */
  queueRunning: boolean
  search: string
  /** 非管理员：删除类按钮禁用（桥那边也会 403）。 */
  readOnly: boolean
  onAdd: () => void
  onPause: () => void
  onResume: () => void
  onDelete: () => void
  onToggleQueue: () => void
  onSearch: (value: string) => void
  onRefresh: () => void
  onSettings: () => void
}

/** 顶部工具栏：卡片的第一行，左边是主操作，右边是搜索。 */
export function Toolbar(props: ToolbarProps) {
  const hasSelection = props.selected.length > 0

  return (
    // 窄屏放不下一行：允许换行，搜索框整行落到第二排。
    // 间距只在窄屏放宽：按钮行和搜索框原来只隔 4 像素，看着挤成一堆。
    // 桌面是一整行，保持原样，别把高度顶上去。
    <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5 max-md:gap-x-1.5 max-md:gap-y-2.5 max-md:py-2">
      <Button
        size="sm"
        className="h-8 gap-1.5 rounded-lg px-2.5"
        onClick={props.onAdd}
        aria-label="添加任务"
      >
        <Plus />
        <span className="hidden sm:inline">添加任务</span>
      </Button>

      <Separator orientation="vertical" className="mx-1 !h-5 hidden sm:block" />

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!hasSelection}
            onClick={props.onPause}
            aria-label="暂停"
            className="touch-hit"
          >
            <Pause />
          </Button>
        </TooltipTrigger>
        <TooltipContent>暂停选中</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!hasSelection}
            onClick={props.onResume}
            aria-label="继续"
            className="touch-hit"
          >
            <Play />
          </Button>
        </TooltipTrigger>
        <TooltipContent>继续选中</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          {/* 禁用的按钮收不到鼠标事件，所以把原因挂在外面这层 span 上（native title）。 */}
          <span
            title={props.readOnly ? "当前账号不是管理员，不能删除任务" : undefined}
            className={props.readOnly ? "cursor-not-allowed" : undefined}
          >
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={!hasSelection || props.readOnly}
              onClick={props.onDelete}
              aria-label="删除"
              className="touch-hit hover:text-destructive"
            >
              <Trash2 />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>
          {props.readOnly ? "当前账号不是管理员，不能删除" : "删除选中"}
        </TooltipContent>
      </Tooltip>

      <Separator orientation="vertical" className="mx-1 !h-5 hidden sm:block" />

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={props.onToggleQueue}
            aria-label="队列开关"
            className="touch-hit"
          >
            {props.queueRunning ? <Pause /> : <Play />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{props.queueRunning ? "暂停全部下载" : "开始全部下载"}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={props.onRefresh}
            aria-label="刷新"
            className="touch-hit"
          >
            <RefreshCw />
          </Button>
        </TooltipTrigger>
        <TooltipContent>立即刷新</TooltipContent>
      </Tooltip>

      <div className="ml-auto flex w-full items-center gap-1.5 max-md:gap-2 sm:w-auto">
        <div className="relative min-w-0 flex-1 sm:flex-none">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={props.search}
            onChange={(e) => props.onSearch(e.target.value)}
            placeholder="搜索名称或地址"
            className="h-8 w-full rounded-lg pl-7 text-[13px] sm:w-52"
            spellCheck={false}
          />
          {props.search !== "" && (
            <button
              type="button"
              onClick={() => props.onSearch("")}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="清空搜索"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={props.onSettings}
              aria-label="设置"
              className="touch-hit rounded-lg"
            >
              <Settings />
            </Button>
          </TooltipTrigger>
          <TooltipContent>设置</TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}
