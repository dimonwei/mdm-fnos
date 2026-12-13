import { useEffect, useMemo, useRef, useState } from "react"
import { ClipboardCopy, Copy, Loader2, Network } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { fetchPeers, type DownloadItem, type PeersAnswer } from "@/lib/api"
import { copyWithToast } from "@/lib/clipboard"
import {
  bytes,
  categoryLabel,
  eta,
  fullTime,
  fullTimeFromUnix,
  percent,
  speed,
  STATUS_LABEL,
} from "@/lib/format"
import { cn } from "@/lib/utils"

/** 运行中的任务每 2 秒刷一次连接；停了就不再问。 */
const REFRESH_MS = 2000
/** 出错后隔久一点再试：桥重启期间不必每 2 秒敲一次门。 */
const RETRY_MS = 5000

const PEER_COLS = "grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_46px_74px_74px_78px_78px]"

/** 引擎给的是 tcp / utp 这类小写键，按行业习惯写出来。 */
function kindLabel(kind: string | undefined): string {
  if (!kind) return "—"
  switch (kind.toLowerCase()) {
    case "utp":
      return "µTP"
    case "tcp":
      return "TCP"
    default:
      return kind.toUpperCase()
  }
}

/** 任务类型：引擎的 kind 是英文键，这里翻成人话。 */
function typeLabel(kind: string | null): string {
  switch ((kind ?? "").toLowerCase()) {
    case "torrent":
      return "种子（BT）"
    case "video":
      return "网页视频"
    case "gallery":
      return "图集"
    default:
      return "直链文件"
  }
}

type Sample = { f: number; u: number; t: number }

export interface TaskDetailDialogProps {
  /** 要看的任务；null 表示弹窗关着。 */
  item: DownloadItem | null
  onClose: () => void
}

/** 任务的详细情况：这一条任务本身的下载数据，加上种子任务的逐条连接。
 *
 *  以前右键只有「连接详情」，而且只对种子任务开放；普通直链任务和已完成的任务
 *  根本没有地方看自己的下载地址、添加时间这些信息。现在合成一个窗口，任何状态、
 *  任何类型都能打开。 */
export function TaskDetailDialog({ item, onClose }: TaskDetailDialogProps) {
  const [answer, setAnswer] = useState<PeersAnswer | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  /** 上一次的累计量：两次之间做差分，才有"当前速度"。 */
  const prevRef = useRef<Map<string, Sample>>(new Map())

  const id = item?.id
  const running = item?.status === "Downloading"
  const torrent = item?.kind === "torrent"

  useEffect(() => {
    // 直链任务引擎不提供对端明细，问了只会拿到「not a torrent」，干脆不问。
    if (id === undefined || !torrent) {
      setAnswer(null)
      setError(null)
      setLoading(false)
      return
    }
    let alive = true
    let timer: number | undefined
    // 换了任务就重新采样，别把上一个任务的对端当成这个任务的。
    prevRef.current = new Map()

    const load = () => {
      fetchPeers(id)
        .then((next) => {
          if (!alive) return
          setAnswer(next)
          setError(null)
          setLoading(false)
          if (running) timer = window.setTimeout(load, REFRESH_MS)
        })
        .catch((e: unknown) => {
          if (!alive) return
          setError(e instanceof Error ? e.message : String(e))
          setLoading(false)
          if (running) timer = window.setTimeout(load, RETRY_MS)
        })
    }

    setAnswer(null)
    setError(null)
    setLoading(true)
    load()
    return () => {
      alive = false
      if (timer) window.clearTimeout(timer)
    }
  }, [id, running, torrent])

  const peers = answer?.peers ?? []
  const trackers = answer?.trackers.length ?? 0

  // 瞬时速度：这一回的累计量减去上一回，除以间隔。首次没有样本，留空白。
  const rates = useMemo(() => {
    const list = answer?.peers ?? []
    const now = Date.now()
    const prev = prevRef.current
    const next = new Map<string, Sample>()
    const out = new Map<string, { down: number; up: number }>()
    for (const p of list) {
      const key = `${p.addr}|${p.kind ?? ""}`
      const old = prev.get(key)
      if (old && now - old.t >= 500) {
        const dt = (now - old.t) / 1000
        out.set(key, {
          down: Math.max(0, (p.fetched - old.f) / dt),
          up: Math.max(0, (p.uploaded - old.u) / dt),
        })
      }
      next.set(key, { f: p.fetched, u: p.uploaded, t: now })
    }
    prevRef.current = next
    return out
  }, [answer])

  // 钩子都在上面跑完了，这里直接不渲染（关着的时候没必要挂一个空弹窗）。
  if (!item) return null

  const pct = percent(item.downloaded, item.size)
  const done = item.status === "Complete"
  const bad = item.status === "Error"
  const finishedAt = fullTimeFromUnix(item.finished)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="flex max-h-[min(88dvh,680px)] w-[min(920px,calc(100vw-2rem))] flex-col gap-3 overflow-hidden">
        <DialogHeader className="min-w-0">
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <Network className="size-4 shrink-0" />
            <span className="truncate">详细情况</span>
          </DialogTitle>
          <DialogDescription className="truncate" title={item.file}>
            {item.file || "（未命名）"}
          </DialogDescription>
        </DialogHeader>

        {/* 状态条：一眼看出进度到哪了 */}
        <div className="flex items-center gap-3">
          <span
            className={cn(
              "shrink-0 rounded-md border px-1.5 py-0.5 text-[11.5px]",
              bad
                ? "border-destructive/40 text-destructive"
                : done
                  ? "border-border text-muted-foreground"
                  : "border-primary/40 text-primary"
            )}
          >
            {STATUS_LABEL[item.status] ?? item.status}
          </span>
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-300",
                done ? "bg-muted-foreground/50" : bad ? "bg-destructive/60" : "bg-primary"
              )}
              style={{ width: `${pct ?? 0}%` }}
            />
          </div>
          <span className="tnum w-11 shrink-0 text-right text-[12px] text-muted-foreground">
            {pct === null ? "—" : `${Math.floor(pct)}%`}
          </span>
        </div>

        {/* 滚动区：信息 + 连接明细放在一起滚，窗口再小也能看全 */}
        <div className="scroll-thin -mx-1 min-h-0 flex-1 overflow-y-auto px-1">
          <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
            <Field label="大小" value={item.size === null ? "未知" : bytes(item.size)} />
            <Field label="已下载" value={bytes(item.downloaded)} />
            {running && <Field label="当前速度" value={speed(item.speed) || "—"} />}
            {running && (
              <Field label="剩余时间" value={eta(item.left, item.speed) || "—"} />
            )}
            <Field label="添加时间" value={fullTime(item.added) || "—"} />
            {finishedAt && <Field label="完成时间" value={finishedAt} />}
            <Field label="任务类型" value={typeLabel(item.kind)} />
            <Field label="分类" value={categoryLabel(item.category)} />
            <Field label="任务编号" value={`#${item.id}`} />
            {done && item.exists === false && (
              <Field label="文件状态" value="文件已不在原来的位置（被移动或删除）" warn />
            )}
            {item.error && <Field label="失败原因" value={item.error} warn />}

            <Field label="下载地址" value={item.url || "—"} copyable />
            <Field label="保存位置" value={item.path || "—"} copyable />
          </div>

          {/* 连接明细 */}
          <div className="mt-4">
            <div className="mb-1.5 flex items-center gap-3 text-[11.5px] text-muted-foreground">
              <span className="font-medium text-foreground">连接明细</span>
              {torrent && !loading && (
                <span>
                  连接 <span className="tnum text-foreground">{peers.length}</span> 个
                </span>
              )}
              {torrent && trackers > 0 && <span>Tracker {trackers} 个</span>}
              {torrent && running && <span className="ml-auto">每 2 秒自动刷新</span>}
            </div>

            {!torrent ? (
              <p className="rounded-md border border-dashed px-3 py-4 text-center text-[12px] text-muted-foreground">
                直链任务由引擎分片并发下载，引擎不提供逐条连接明细。
              </p>
            ) : error ? (
              <p className="rounded-md border border-dashed px-3 py-4 text-center text-[12px] text-destructive">
                {error}
                {running && (
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    过几秒会自动重试
                  </span>
                )}
              </p>
            ) : loading && peers.length === 0 ? (
              <p className="flex items-center justify-center gap-1.5 rounded-md border border-dashed px-3 py-4 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                正在读取…
              </p>
            ) : peers.length === 0 ? (
              <p className="rounded-md border border-dashed px-3 py-4 text-center text-[12px] text-muted-foreground">
                {running
                  ? "还没连上任何对端。种子刚开始下载，或者暂时没人做种。"
                  : "任务已结束，没有活动连接。"}
              </p>
            ) : (
              <>
                <div
                  className={cn(
                    PEER_COLS,
                    "grid gap-2 border-b px-1 pb-1.5 text-[11px] text-muted-foreground"
                  )}
                >
                  <span>地址</span>
                  <span>客户端</span>
                  <span>协议</span>
                  <span className="text-right">下行</span>
                  <span className="text-right">上行</span>
                  <span className="text-right">已接收</span>
                  <span className="text-right">已发送</span>
                </div>
                {peers.map((p) => {
                  const key = `${p.addr}|${p.kind ?? ""}`
                  const rate = rates.get(key)
                  return (
                    <div
                      // 同一地址可能同时有 TCP 与 µTP 两条连接，key 要带上协议才唯一。
                      key={key}
                      className={cn(
                        PEER_COLS,
                        "grid items-center gap-2 rounded-md px-1 py-1 text-[12.5px]"
                      )}
                    >
                      <span className="tnum truncate" title={p.addr}>
                        {p.addr}
                      </span>
                      <span className="truncate text-muted-foreground" title={p.client ?? ""}>
                        {p.client || "—"}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {kindLabel(p.kind)}
                      </span>
                      <span className="tnum text-right">{rate ? speed(rate.down) : ""}</span>
                      <span className="tnum text-right text-muted-foreground">
                        {rate ? speed(rate.up) : ""}
                      </span>
                      <span className="tnum text-right">{bytes(p.fetched)}</span>
                      <span className="tnum text-right text-muted-foreground">
                        {bytes(p.uploaded)}
                      </span>
                    </div>
                  )
                })}
              </>
            )}
          </div>
        </div>

        {/* 常用两个复制动作放到底部，省得关掉窗口再回右键菜单 */}
        <div className="flex shrink-0 gap-2 border-t pt-2.5">
          <button
            type="button"
            disabled={!item.url}
            onClick={() => void copyWithToast(item.url, "下载地址已复制")}
            className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] text-foreground/80 transition-colors hover:bg-accent disabled:opacity-40"
          >
            <Copy className="size-3.5" />
            复制下载地址
          </button>
          <button
            type="button"
            disabled={!item.path}
            onClick={() => void copyWithToast(item.path, "保存路径已复制")}
            className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] text-foreground/80 transition-colors hover:bg-accent disabled:opacity-40"
          >
            <ClipboardCopy className="size-3.5" />
            复制保存路径
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** 一行「标签 值」。值默认可以选中复制，长地址自动折行。 */
function Field({
  label,
  value,
  copyable,
  warn,
}: {
  label: string
  value: string
  copyable?: boolean
  warn?: boolean
}) {
  return (
    <>
      <span className="pt-0.5 text-[11.5px] text-muted-foreground">{label}</span>
      <span
        className={cn(
          "min-w-0 break-all select-text",
          warn ? "text-destructive" : "text-foreground",
          copyable && "cursor-text"
        )}
      >
        {value}
      </span>
    </>
  )
}
