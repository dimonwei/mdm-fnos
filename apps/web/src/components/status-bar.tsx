import type { ListAnswer } from "@/lib/api"
import { Lock } from "lucide-react"
import { bytes, speed } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { Conn } from "@/hooks/use-library"

export interface StatusBarProps {
  conn: Conn
  error: string | null
  list: ListAnswer | null
  /** 当前筛选下可见的条数。 */
  shown: number
  /** 非管理员：说明这个账号只能查看（删除/保存都被桥拒绝）。 */
  readOnly: boolean
  /** 点开源声明那一行。 */
  onOpenSource: () => void
}

/** 底部状态栏：一行小字，跟桌面下载器的习惯一致。 */
export function StatusBar({ conn, error, list, shown, readOnly, onOpenSource }: StatusBarProps) {
  const totalSpeed = list?.speed ?? 0
  const active = list?.downloads.filter((d) => d.status === "Downloading").length ?? 0
  const total = list?.downloads.length ?? 0

  const label = conn === "live" ? "已连接" : conn === "down" ? "未连接" : "连接中"
  const dot =
    conn === "live" ? "bg-emerald-500" : conn === "down" ? "bg-destructive" : "bg-muted-foreground"

  return (
    // data-status-bar 是给自检用的：以前那支自检拿 `[data-status-bar], footer` 去取这个元素，
    // 两个都不存在，于是取到 null、宽度恒为 0，「状态栏在视口内」这条断言永远通过——
    // 等于从来没验过。挂上属性之后它才真的在量东西。
    <div
      data-status-bar=""
      className="flex h-8 shrink-0 items-center gap-2 overflow-hidden border-t px-2.5 text-[11px] whitespace-nowrap text-muted-foreground max-md:justify-between sm:gap-3"
    >
      <span className="flex shrink-0 items-center gap-1.5">
        <span className={cn("size-1.5 rounded-full", dot)} />
        {label}
      </span>

      {conn === "down" && error && (
        <span className="min-w-0 truncate text-destructive" title={error}>
          {error}
        </span>
      )}

      <span className="tnum shrink-0">
        速度 <span className="text-foreground">{totalSpeed ? speed(totalSpeed) : "0 B/秒"}</span>
      </span>

      {/* 窄屏只留"速度"和"剩余空间"两个数：活动数与总数在列表上方的筛选条里已经有了。 */}
      <span className="tnum hidden shrink-0 sm:inline">
        活动 <span className="text-foreground">{active}</span>
      </span>

      <span className="tnum hidden shrink-0 sm:inline">
        共 <span className="text-foreground">{total}</span> 项
        {shown !== total && <span className="ml-1">（显示 {shown}）</span>}
      </span>

      {/* 只读态用一行小字说清楚，不做横幅；管理员看到的还是原来的状态栏。
          窄屏没有这一行的位置，改由工具栏的禁用提示承担。 */}
      {readOnly && (
        <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap sm:flex">
          <Lock className="size-3" />
          当前账号不是管理员，只能查看
        </span>
      )}

      {/* 右半边：开源入口 + 剩余空间。ml-auto 挂在容器上，因为按钮窄屏时是 display:none。
          窄屏要把它清掉：那时容器用 justify-between 均分，留着 ml-auto 会先吃掉空白，
          三项又挤回两头。 */}
      <span className="ml-auto flex shrink-0 items-center gap-3 max-md:ml-0">
        {/* 600px：560~590 时塞进去会让某个标签折行、状态栏文字上下溢出（scrollHeight 39 > 32）。
            py-1：这行本来只有 16 像素高，手指几乎点不中。补到 24 之后仍塞得进 32 像素的状态栏，
            再加 touch-hit 让命中层铺满整条（被 overflow: hidden 裁到 32 为止）。 */}
        <button
          type="button"
          onClick={onOpenSource}
          title="开源项目 Mister Download Manager 的飞牛移植版，点开看完整声明"
          className="touch-hit hidden shrink-0 py-1 whitespace-nowrap underline-offset-2 hover:text-foreground hover:underline min-[600px]:inline-flex"
        >
          开源 · 移植版
        </button>

        <span className="tnum">
          剩余空间 <span className="text-foreground">{bytes(list?.free ?? null)}</span>
        </span>
      </span>
    </div>
  )
}
