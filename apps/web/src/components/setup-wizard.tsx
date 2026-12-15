import { useEffect, useState } from "react"
import { FolderOpen, Loader2, Lock, Play } from "lucide-react"
import { Button } from "@/components/ui/button"
import { HintTitle } from "@/components/hint"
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
  ApiError,
  fetchPlaces,
  fetchSetup,
  runSetup,
  type EditableSettings,
  type Place,
  type SetupStatus,
} from "@/lib/api"
import { pickNativeDirResult } from "@/lib/trim"

export interface SetupWizardProps {
  onDone: (message: string, kind: "ok" | "warn" | "error") => void
  /** 非管理员：提交按钮禁用并说明原因（桥那边也会再拒一次）。 */
  readOnly: boolean
}

/** 首次初始化：只问保存位置与线程数，其余在设置里改。 */
export function SetupWizard(props: SetupWizardProps) {
  const [status, setStatus] = useState<SetupStatus | null>(null)
  // 只列可用位置：存储卷与应用共享目录，系统目录不出现。
  const [places, setPlaces] = useState<Place[]>([])
  const [step, setStep] = useState(0)
  const [dir, setDir] = useState("")
  const [threads, setThreads] = useState("32")
  const [unlock, setUnlock] = useState(false)
  const [limitOn, setLimitOn] = useState(false)
  const [limitKb, setLimitKb] = useState("512")
  const [picking, setPicking] = useState(false)
  const [pickNote, setPickNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let gone = false
    fetchSetup()
      .then((s) => {
        if (gone) return
        setStatus(s)
        setDir(s.downloads_dir || "")
      })
      .catch((e) => {
        if (gone) return
        setError(e instanceof ApiError ? e.message : "读不到初始化信息")
      })
    // 可用位置读失败不致命，手动「选择」仍可用。
    fetchPlaces()
      .then((r) => {
        if (!gone) setPlaces(r.places ?? [])
      })
      .catch(() => {
        /* 忽略：还有「选择」这条路 */
      })
    return () => {
      gone = true
    }
  }, [])

  const threadNum = Number(threads)
  const maxThreads = unlock ? 128 : 32
  const threadBad = !Number.isFinite(threadNum) || threadNum < 1 || threadNum > maxThreads
  const kbBad = limitOn && !(Number(limitKb) >= 1)
  const dirBad = dir.trim() === ""

  /** 点「选择」只走飞牛的文件管理器，挑中即授权。 */
  async function chooseDir() {
    setPickNote(null)
    setPicking(true)
    try {
      const r = await pickNativeDirResult()
      if (r.path) {
        setDir(r.path)
        setPickNote({ kind: "ok", text: `已挑到 ${r.path}，并已授权给本应用` })
        return
      }
      // 取消时静默；宿主不可用只说原因。
      if (r.error) setPickNote({ kind: "error", text: r.error })
    } finally {
      setPicking(false)
    }
  }

  async function submit() {
    // 只读态兜底：按钮已禁用，这里再挡一次。
    if (props.readOnly) return
    if (busy || dirBad || threadBad || kbBad) return
    setBusy(true)
    setError(null)
    const settings: EditableSettings = {
      max_connections: Math.round(threadNum),
      many_connections: unlock,
      speed_limit_on: limitOn,
      speed_limit_kb: limitOn ? Math.round(Number(limitKb)) : 512,
    }
    try {
      const r = await runSetup(dir.trim(), settings)
      props.onDone(
        r.restart === false ? "初始化已保存，引擎下次启动生效" : "初始化完成，可以开始下载了",
        r.restart === false ? "warn" : "ok"
      )
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "初始化失败")
      setBusy(false)
    }
  }

  return (
    <Dialog open>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] sm:max-w-[480px]"
        // 初始化没完成不关闭，否则下载会落到应用自己的目录里。
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>第一次使用</DialogTitle>
          <DialogDescription>
            先定两件事：文件存到哪、开几个线程。以后都能在设置里改。
          </DialogDescription>
        </DialogHeader>

        {status === null && error === null && (
          <div className="flex items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Loader2 className="animate-spin" />
            正在读取…
          </div>
        )}

        {status !== null && step === 0 && (
          <div className="flex flex-col gap-2.5">
            <section className="rounded-lg border bg-muted/30 p-3">
              <HintTitle
                className="mb-2"
                title="文件存到哪"
                text="文件存到你的存储卷里，飞牛「文件管理」里也能看到、能直接播放。下面列的都是你有权限的位置，系统目录不会出现。目录不存在会自动建；建好后会在里面按分类各开一个子文件夹。"
              />
              <div className="flex items-center gap-1.5">
                <div
                  className="min-w-0 flex-1 truncate rounded-lg border bg-card px-2 py-1.5 font-mono text-[11px]"
                  title={dir}
                >
                  {dir || "（还没选）"}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 gap-1 rounded-lg"
                  onClick={() => void chooseDir()}
                  disabled={picking}
                >
                  {picking ? <Loader2 className="animate-spin" /> : <FolderOpen />}
                  选择
                </Button>
              </div>
              {pickNote && (
                <div className="mt-1.5">
                  <p
                    className={
                      pickNote.kind === "error"
                        ? "text-[11px] text-destructive"
                        : "text-[11px] text-muted-foreground"
                    }
                  >
                    {pickNote.text}
                  </p>
                </div>
              )}
              {dirBad && <p className="mt-1.5 text-[11px] text-destructive">要先选一个目录</p>}
              {places.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">用这里：</span>
                  {places
                    .filter((p) => p.writable)
                    .slice(0, 6)
                    .map((p) => (
                      <button
                        key={p.path}
                        type="button"
                        title={p.path}
                        onClick={() => setDir(p.path)}
                        className="rounded-md border px-1.5 py-0.5 text-[11px] text-foreground/85 hover:bg-accent"
                      >
                        {p.name}
                      </button>
                    ))}
                </div>
              )}
            </section>
          </div>
        )}

        {status !== null && step === 1 && (
          <div className="flex flex-col gap-2.5">
            <section className="rounded-lg border bg-muted/30 p-3">
              <HintTitle
                className="mb-2"
                title="开几个线程"
                text="每个文件同时开几个连接。默认 32，家用宽带已经够用；站点限速时再往下调。"
              />
              <div className="flex items-center gap-2">
                <Label htmlFor="wiz-threads" className="shrink-0 text-[13px]">
                  线程数
                </Label>
                <Input
                  id="wiz-threads"
                  type="number"
                  min={1}
                  max={maxThreads}
                  value={threads}
                  onChange={(e) => setThreads(e.target.value)}
                  className="h-8 w-24 rounded-lg text-[13px]"
                  aria-invalid={threadBad}
                />
                <span className="text-[11px] text-muted-foreground">
                  {threadBad ? `要在 1–${maxThreads} 之间` : ""}
                </span>
              </div>
              <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                <Checkbox
                  checked={unlock}
                  onCheckedChange={(v) => {
                    const on = v === true
                    setUnlock(on)
                    if (!on && Number(threads) > 32) setThreads("32")
                  }}
                />
                允许超过 32 个连接
              </label>
            </section>

            <section className="rounded-lg border bg-muted/30 p-3">
              <HintTitle
                className="mb-2"
                title="要不要限速"
                text="默认不限速。NAS 还要给别的设备用时，可以给单个文件压一个上限。"
              />
              <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                <Checkbox checked={limitOn} onCheckedChange={(v) => setLimitOn(v === true)} />
                限制每个文件的下载速度
              </label>
              <div className="mt-2 flex items-center gap-2">
                <Label htmlFor="wiz-kb" className="shrink-0 text-[13px]">
                  最大速度
                </Label>
                <Input
                  id="wiz-kb"
                  type="number"
                  min={1}
                  value={limitKb}
                  onChange={(e) => setLimitKb(e.target.value)}
                  disabled={!limitOn}
                  className="h-8 w-24 rounded-lg text-[13px]"
                  aria-invalid={kbBad}
                />
                <span className="text-[11px] text-muted-foreground">KB/秒</span>
              </div>
            </section>
          </div>
        )}

        {error && <p className="text-[12px] text-destructive">{error}</p>}

        {/* 只读态当场说明，措辞与桥侧 403 一致。 */}
        {props.readOnly && (
          <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <Lock className="size-3 shrink-0" />
            初始化需要管理员来做，请用管理员账号打开这个应用
          </p>
        )}

        <DialogFooter>
          <span className="mr-auto text-[11px] text-muted-foreground">
            {step + 1} / 2 · 版本 {status?.version || "未知"}
          </span>
          {step === 1 && (
            <Button variant="outline" size="sm" onClick={() => setStep(0)} disabled={busy}>
              上一步
            </Button>
          )}
          {step === 0 ? (
            <Button size="sm" onClick={() => setStep(1)} disabled={dirBad}>
              下一步
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => void submit()}
              disabled={busy || threadBad || kbBad || props.readOnly}
              title={
                props.readOnly ? "初始化需要管理员来做，请用管理员账号打开这个应用" : undefined
              }
            >
              {busy ? <Loader2 className="animate-spin" /> : <Play />}
              {busy ? "正在准备…" : "开始使用"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
