import { useEffect, useState } from "react"
import { FolderOpen, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import type { CategoryInfo, Command, QueueInfo } from "@/lib/api"
import { ApiError, checkDir } from "@/lib/api"
import { categoryLabel } from "@/lib/format"
import { openAppSettingPage } from "@/lib/host"
import { pickNativeDirResult } from "@/lib/trim"
import { useNarrow } from "@/hooks/use-narrow"

export interface AddDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  categories: CategoryInfo[]
  queues: QueueInfo[]
  defaultCategory: string
  /** 逐条添加并如实报结果。 */
  onAdd: (cmd: Command) => Promise<unknown>
  onDone: (message: string, kind: "ok" | "warn" | "error") => void
}

const NONE = "__none__"

/** 加任务对话框：一行一个地址，可批量。 */
export function AddDialog(props: AddDialogProps) {
  const [text, setText] = useState("")
  const [dir, setDir] = useState("")
  const [name, setName] = useState("")
  const [category, setCategory] = useState(props.defaultCategory || NONE)
  const [queue, setQueue] = useState(NONE)
  const [later, setLater] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 正在飞牛的原生选择器里挑目录。 */
  const [picking, setPicking] = useState(false)
  /** 「保存到」这一行的即时回话：能写、不能写、以及要不要给一个「去授权」。 */
  const [dirNote, setDirNote] = useState<{
    kind: "ok" | "error"
    text: string
    auth?: boolean
  } | null>(null)
  const narrow = useNarrow()

  // 每次打开都回到干净状态。
  useEffect(() => {
    if (!props.open) return
    setText("")
    setDir("")
    setName("")
    setCategory(props.defaultCategory || NONE)
    setQueue(NONE)
    setLater(false)
    setBusy(false)
    setError(null)
    setPicking(false)
    setDirNote(null)
  }, [props.open, props.defaultCategory])

  const urls = text
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "" && !s.startsWith("#"))
  const single = urls.length === 1

  /** 验一次"这个文件夹到底能不能往里写"，顺手把结论摆在输入框下面。
   *
   *  判定放在桥里做（和真正加任务时是同一个函数）：页面这边只按返回的编号分流。
   *  越界（不在存储卷/共享目录里）没法靠授权解决，只能换位置，所以不给「去授权」；
   *  只有 `dir-not-writable` 才说明"位置对、权限没到位"。 */
  async function confirmDir(path: string) {
    const target = path.trim()
    if (target === "") {
      setDirNote(null)
      return
    }
    try {
      await checkDir(target)
      setDirNote({ kind: "ok", text: "这个文件夹能写，文件会存到这儿" })
    } catch (e) {
      const code = e instanceof ApiError ? e.code : ""
      setDirNote({
        kind: "error",
        text: e instanceof ApiError ? e.message : "这个文件夹用不了，换一个或者留空用默认目录",
        auth: code === "dir-not-writable",
      })
    }
  }

  /** 选文件夹：走飞牛原生选择器，选中的目录会被当场授权给本应用。
   *  选不到（没授权、宿主不在）时把原因留在下面，需要授权的再给一个入口。 */
  async function chooseDir() {
    if (picking || busy) return
    setPicking(true)
    setDirNote(null)
    try {
      const r = await pickNativeDirResult()
      if (r.path) {
        setDir(r.path)
        await confirmDir(r.path)
        return
      }
      // 取消时什么都不做（r.path 和 r.error 都空）。
      if (r.error) {
        setDirNote({ kind: "error", text: r.error, auth: r.needsAuth === true })
      }
    } finally {
      setPicking(false)
    }
  }

  /** 去授权：打开本应用在飞牛里的设置页，那一页有授权目录的入口。
   *  打不开（普通浏览器里没有宿主）就把下一步写清楚，别让人点了个没反应的按钮。 */
  async function goAuthorize() {
    const r = await openAppSettingPage()
    if (r.ok) {
      setDirNote({ kind: "ok", text: "已经打开应用设置页，授权完回来重新点一下「选择」" })
      return
    }
    setDirNote({
      kind: "error",
      text: `${r.reason ?? "打不开应用设置页"}。也可以在飞牛「文件管理」里把这个文件夹的权限给「mdm」应用，再回来重新选。`,
    })
  }

  async function submit() {
    if (urls.length === 0) {
      setError("请先填写下载地址")
      return
    }
    setBusy(true)
    setError(null)
    let ok = 0
    /** 磁力链接要先取种子信息，期间列表只显示「解析种子里」。 */
    let pending = 0
    const failed: { url: string; why: string }[] = []
    for (const url of urls) {
      const cmd: Command = { url, silent: true }
      if (dir.trim() !== "") cmd.dir = dir.trim()
      // 文件名只对单个地址有效。
      if (single && name.trim() !== "") cmd.name = name.trim()
      if (category !== NONE) cmd.category = category
      if (queue !== NONE) cmd.queue = queue
      if (later) cmd.later = true
      try {
        const answer = (await props.onAdd(cmd)) as { pending?: boolean } | undefined
        if (answer?.pending) pending++
        ok++
      } catch (e) {
        failed.push({ url, why: e instanceof ApiError ? e.message : "添加失败" })
      }
    }
    setBusy(false)

    if (failed.length === 0) {
      // 全是磁力且仍在解析时，回执要写明，不能只说「已加入」。
      if (pending === ok) {
        props.onDone(
          ok === 1
            ? "已提交，正在取种子信息（最多约三分钟），取到后出现在列表里"
            : `已提交 ${ok} 个磁力链接，正在取种子信息，取到后出现在列表里`,
          "ok"
        )
      } else if (pending > 0) {
        props.onDone(
          `已加入 ${ok} 条，其中 ${pending} 个磁力链接还在取种子信息`,
          "ok"
        )
      } else {
        props.onDone(ok === 1 ? "已加入下载" : `已加入 ${ok} 个下载`, "ok")
      }
      props.onOpenChange(false)
      return
    }
    // 部分成功：说明成/败条数与原因，窗口不关以便修改。
    const why = failed[0]
    if (ok === 0) {
      setError(
        failed.length === 1
          ? `${why.url}：${why.why}`
          : `${failed.length} 条都没能加入，例如 ${why.url}：${why.why}`
      )
      return
    }
    props.onDone(
      `已加入 ${ok} 条，${failed.length} 条没成（${why.url}：${why.why}）`,
      "warn"
    )
    props.onOpenChange(false)
  }

  return (
    <Dialog open={props.open} onOpenChange={(v) => !busy && props.onOpenChange(v)}>
      {/* 高度用 svh（小视口）而不是 dvh：手机上键盘一弹，dvh 会跟着缩，弹窗要重排一次；
          svh 不随键盘变，弹窗尺寸稳住，剩下的交给滚动。
          自动聚焦也要拦：对话框默认把焦点给第一个可聚焦元素，也就是那个多行输入框，
          手机上等于一打开就弹键盘，实测占了打开耗时的四成。窄屏改成把焦点给弹窗本体，
          读屏软件仍有上下文，但不会弹键盘。 */}
      <DialogContent
        className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-[520px]"
        onOpenAutoFocus={(e) => {
          if (!narrow) return
          // 窄屏不按默认把焦点塞进输入框（那会立刻弹键盘），但也不能让焦点留在页面上：
          // 读屏软件要靠焦点判断"现在在弹窗里"。改成画完这一帧再把焦点交给弹窗本体，
          // preventScroll 免得它顺手把页面滚一下。
          e.preventDefault()
          const el = e.currentTarget as HTMLElement | null
          requestAnimationFrame(() => el?.focus?.({ preventScroll: true }))
        }}
      >
        <DialogHeader>
          <DialogTitle>添加下载</DialogTitle>
          <DialogDescription>
            支持 HTTP、HTTPS、FTP 与磁力链接；一行一个，可一次加多个。
            磁力链接要先把种子信息取回来（最多约三分钟），这期间列表里显示「解析种子里」。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="add-url">下载地址</Label>
            <Textarea
              id="add-url"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // Ctrl+Enter 提交。
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void submit()
              }}
              placeholder={"https://example.com/file.zip\nmagnet:?xt=urn:btih:…"}
              // field-sizing-fixed：输入框默认随内容撑宽，长链接会把对话框推出屏幕。
              className="field-sizing-fixed h-24 min-w-0 resize-none overflow-y-auto break-all font-mono text-[12px]"
              spellCheck={false}
              // 手机上不自动聚焦：一聚焦键盘立刻弹起来，视口高度跟着变，
              // 弹窗要重排一次，表现出来就是"点开卡一下"。实测聚焦占了打开耗时的三成。
              // 桌面键盘常驻，自动聚焦才省事。
              autoFocus={!narrow}
            />
            {urls.length > 1 && (
              <p className="text-[11px] text-muted-foreground">已识别 {urls.length} 个地址</p>
            )}
          </div>

          {/* 附加选项。 */}
          <div className="rounded-lg border bg-muted/30 p-2.5">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-category">分类</Label>
                <Select value={category} onValueChange={setCategory}>
                  <SelectTrigger id="add-category" className="h-8 w-full text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>自动判断</SelectItem>
                    {props.categories.map((c) => (
                      <SelectItem key={c.key} value={c.key}>
                        {categoryLabel(c.key, c.name)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-queue">队列</Label>
                <Select value={queue} onValueChange={setQueue}>
                  <SelectTrigger id="add-queue" className="h-8 w-full text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>默认队列</SelectItem>
                    {props.queues.map((q) => (
                      <SelectItem key={q.name} value={q.name}>
                        {q.name === "Main download queue" ? "主下载队列" : q.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-name">文件名</Label>
                <Input
                  id="add-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={single ? "留空则自动取名" : "批量添加时不可指定"}
                  disabled={!single}
                  className="h-8 min-w-0 text-[13px]"
                  spellCheck={false}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-dir">保存到</Label>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="add-dir"
                    value={dir}
                    onChange={(e) => {
                      setDir(e.target.value)
                      // 改了内容，之前的结论就不作数了，免得"能写"的绿字挂在另一个路径上。
                      if (dirNote) setDirNote(null)
                    }}
                    onBlur={() => void confirmDir(dir)}
                    placeholder="留空则用默认目录"
                    className="h-8 min-w-0 flex-1 text-[13px]"
                    spellCheck={false}
                    // 路径长，输入框放不下时交给系统的悬停提示，不挤排版。
                    title={dir || undefined}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    className="touch-hit h-8 w-8 shrink-0"
                    onClick={() => void chooseDir()}
                    disabled={picking || busy}
                    aria-label="选择文件夹"
                    title="在飞牛里选一个文件夹"
                  >
                    {picking ? <Loader2 className="animate-spin" /> : <FolderOpen />}
                  </Button>
                </div>
              </div>
            </div>

            {/* 保存位置的即时回话。放在整块下面占满宽度：路径本身很长，
                挤在半个格子里会把结论折成两行，看不全。
                只有"位置对、权限没到位"才给「去授权」，越界的情况换位置才有用。 */}
            {dirNote && (
              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-relaxed">
                <span className={dirNote.kind === "ok" ? "text-muted-foreground" : "text-destructive"}>
                  {dirNote.text}
                </span>
                {dirNote.auth && (
                  <button
                    type="button"
                    onClick={() => void goAuthorize()}
                    className="touch-hit rounded border border-border px-1.5 py-0.5 text-[11.5px] text-foreground hover:bg-accent"
                  >
                    去授权
                  </button>
                )}
              </div>
            )}
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
            <Checkbox checked={later} onCheckedChange={(v) => setLater(v === true)} />
            先加入队列，不马上开始
          </label>

          {error && <p className="text-[12px] text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => props.onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || urls.length === 0}>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? "添加中…" : "开始下载"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
