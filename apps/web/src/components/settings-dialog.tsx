import { useEffect, useMemo, useState, type ReactNode } from "react"
import {
  Bot,
  Check,
  Copy,
  FolderOpen,
  Gauge,
  Info,
  KeyRound,
  Link2,
  Loader2,
  Network,
  RotateCw,
  Server,
  Settings2,
  TriangleAlert,
} from "lucide-react"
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
import { AppSettingLink } from "@/components/app-setting-link"
import { Hint, HintTitle } from "@/components/hint"
import { OpenSourceCard } from "@/components/open-source-notice"
import { copyWithToast } from "@/lib/clipboard"
import { pickNativeDirResult } from "@/lib/trim"
import { useLeaveTips } from "@/hooks/use-host"
import {
  ApiError,
  checkDir,
  createMcpToken,
  fetchMcp,
  fetchSettings,
  revokeMcpToken,
  saveSettings,
  type EditableSettings,
  type McpStatus,
  type SettingsData,
  fetchTrackerList,
  testTrackerList,
  type TrackerListInfo,
} from "@/lib/api"
import { fullTimeFromUnix } from "@/lib/format"
import { cn } from "@/lib/utils"

export interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 非管理员：保存禁用，底部小字说明「只能查看」（桥那边也会 403）。 */
  readOnly: boolean
  onSaved: (message: string, kind: "ok" | "warn" | "error") => void
}

type TabKey =
  | "general"
  | "location"
  | "connection"
  | "speed"
  | "proxy"
  | "remote"
  | "ai"
  | "about"

const TABS: { key: TabKey; label: string; icon: typeof Gauge }[] = [
  { key: "general", label: "常规", icon: Settings2 },
  { key: "location", label: "保存位置", icon: FolderOpen },
  { key: "connection", label: "连接", icon: Network },
  { key: "speed", label: "限速", icon: Gauge },
  { key: "proxy", label: "代理", icon: Server },
  { key: "remote", label: "远程管理", icon: Link2 },
  { key: "ai", label: "MCP 服务", icon: Bot },
  { key: "about", label: "关于", icon: Info },
]

/** 页面上的默认值：引擎没写过的项就按这些显示（与引擎自己的默认一致）。 */
const DEFAULTS: Required<Omit<EditableSettings, "proxy_pass" | "aria2_token">> = {
  one_folder: false,
  duplicate_action: 0,
  user_agent: "",
  max_connections: 32,
  many_connections: false,
  speed_limit_on: false,
  speed_limit_kb: 512,
  limiter_on_startup: false,
  global_limit_on: false,
  global_limit_kb: 2048,
  global_only_active: false,
  proxy_mode: 0,
  proxy_kind: "http",
  proxy_host: "",
  proxy_port: "",
  proxy_user: "",
  proxy_http: true,
  proxy_https: true,
  proxy_ftp: false,
  proxy_remote_dns: true,
  // 引擎默认是关的（要主动去外网取一份列表，不该替人决定）。开着才有用。
  torrent_public_trackers: false,
  // 空串 = 用引擎内置的默认地址；「恢复默认」就是把它清空。
  torrent_public_trackers_url: "",
  remote_on: false,
  remote_port: 8463,
  aria2_on: false,
  aria2_port: 6800,
  aria2_network: false,
  proxy_pass_set: false,
  aria2_token_set: false,
  remote_pass_set: false,
}

const EDIT_KEYS = Object.keys(DEFAULTS).filter(
  (k) => k !== "proxy_pass_set" && k !== "aria2_token_set" && k !== "remote_pass_set"
) as (keyof EditableSettings)[]

/** 设置：分页，改完一次保存，引擎自己重启。 */
export function SettingsDialog(props: SettingsDialogProps) {
  const [tab, setTab] = useState<TabKey>("general")
  const [data, setData] = useState<SettingsData | null>(null)
  const [draft, setDraft] = useState<EditableSettings>({ ...DEFAULTS })
  const [initial, setInitial] = useState<EditableSettings>({ ...DEFAULTS })
  const [downloads, setDownloads] = useState("")
  const [downloads0, setDownloads0] = useState("")
  const [pass, setPass] = useState("")
  /** 网页访问密码的草稿。和代理密码一样，只往上传、从不回显。 */
  const [webPass, setWebPass] = useState("")
  /** AI 接入：令牌明文只在生成那一刻出现一次，之后页面只显示前 8 位。 */
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [mcpToken, setMcpToken] = useState("")
  const [mcpBusy, setMcpBusy] = useState(false)
  const [mcpNote, setMcpNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [pickNote, setPickNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null)
  /** 公共 tracker 列表：现在的地址、引擎上次取到没有、以及「测一测」的结果。 */
  const [tracker, setTracker] = useState<TrackerListInfo | null>(null)
  const [trackerBusy, setTrackerBusy] = useState(false)
  const [trackerNote, setTrackerNote] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null
  )

  /** 选目录：只走飞牛的文件管理器，不提供本地列表。 */
  async function chooseDir() {
    setPickNote(null)
    setPicking(true)
    try {
      const r = await pickNativeDirResult()
      if (r.path) {
        setDownloads(r.path)
        // 挑完立刻问一次桥"这个目录能不能写"。以前是列一次子目录看 writable，
        // 目录里文件多的时候白读一遍；现在有专门的一问，回答和真正保存时是同一个判定。
        try {
          await checkDir(r.path)
          setPickNote({ kind: "ok", text: `已挑到 ${r.path}，并已授权给本应用` })
        } catch (e) {
          const code = e instanceof ApiError ? e.code : ""
          setPickNote({
            kind: "error",
            text:
              code === "dir-not-writable"
                ? `${r.path} 还没授权给本应用：点下面的「管理授权目录」把它加上，再回来选一次`
                : e instanceof ApiError
                  ? e.message
                  : `${r.path} 这个文件夹用不了，换一个`,
          })
        }
        return
      }
      if (r.error) {
        // 和授权有关的失败，把下一步指到下面那个「管理授权目录」上，
        // 不再另开一个按钮——同一页上两个入口反而不知道该点哪个。
        setPickNote({
          kind: "error",
          text: r.needsAuth
            ? `${r.error}。也可以点下面的「管理授权目录」手动加一个`
            : r.error,
        })
      }
      // 取消时什么都不做。
    } finally {
      setPicking(false)
    }
  }

  /** 读 AI 接入状态。读不到不打扰人——切到那一页会再试一次。 */
  async function loadMcp() {
    try {
      setMcp(await fetchMcp())
    } catch {
      /* 保持"未启用"的样子，点生成时还会再报一次 */
    }
  }

  /** 读公共 tracker 列表的现状。读不到就不显示那行小字，设置本身不受影响。 */
  async function loadTracker() {
    try {
      setTracker(await fetchTrackerList())
    } catch {
      /* 引擎没在跑、缓存文件还没生成，都会走到这里 */
    }
  }

  /** 拿现在的地址去 NAS 上真取一次：通不通、取到几条，一次说清楚。 */
  async function testTracker() {
    if (trackerBusy) return
    setTrackerBusy(true)
    setTrackerNote(null)
    try {
      const url = String(draft.torrent_public_trackers_url ?? "").trim()
      const r = await testTrackerList(url)
      const first = r.sample[0] ?? ""
      setTrackerNote({
        kind: "ok",
        text: first ? `通了：取到 ${r.count} 条，第一条是 ${first}` : `通了：取到 ${r.count} 条`,
      })
    } catch (e) {
      setTrackerNote({
        kind: "error",
        text: e instanceof ApiError ? e.message : "没取到，换一个地址再试",
      })
    } finally {
      setTrackerBusy(false)
    }
  }

  async function genMcp() {
    setMcpBusy(true)
    setMcpNote(null)
    try {
      const r = await createMcpToken()
      setMcpToken(r.token)
      setMcp(await fetchMcp())
      setMcpNote("新令牌已生成。关掉这个窗口就再也看不到完整的了，现在就复制走。")
    } catch (e) {
      setMcpNote(e instanceof ApiError ? e.message : "生成失败，稍后再试")
    } finally {
      setMcpBusy(false)
    }
  }

  async function dropMcp() {
    setMcpBusy(true)
    setMcpNote(null)
    try {
      await revokeMcpToken()
      setMcpToken("")
      setMcp(await fetchMcp())
      setMcpNote("令牌已吊销。已经连上的 AI 客户端会立刻失去访问权。")
    } catch (e) {
      setMcpNote(e instanceof ApiError ? e.message : "吊销失败，稍后再试")
    } finally {
      setMcpBusy(false)
    }
  }

  useEffect(() => {
    if (!props.open) return
    let gone = false
    setError(null)
    setBusy(false)
    setPass("")
    setWebPass("")
    setPickNote(null)
    setData(null)
    setTab("general")
    setMcpToken("")
    setMcpNote(null)
    setTrackerNote(null)
    void loadMcp()
    void loadTracker()
    fetchSettings()
      .then((d) => {
        if (gone) return
        const filled: EditableSettings = { ...DEFAULTS }
        for (const key of EDIT_KEYS) {
          const v = (d.settings as Record<string, unknown>)[key as string]
          if (v !== undefined && v !== null) {
            ;(filled as Record<string, unknown>)[key as string] = v
          }
        }
        // 密码与令牌只回「有没有」，不参与改动比较。
        filled.proxy_pass_set = d.settings.proxy_pass_set ?? false
        filled.aria2_token_set = d.settings.aria2_token_set ?? false
        filled.remote_pass_set = d.settings.remote_pass_set ?? false
        filled.aria2_token = d.settings.aria2_token
        setData(d)
        setDraft(filled)
        setInitial({ ...filled })
        setDownloads(d.info.downloads_dir || "")
        setDownloads0(d.info.downloads_dir || "")
      })
      .catch((e) => {
        if (gone) return
        setError(e instanceof ApiError ? e.message : "读不到设置")
      })
    return () => {
      gone = true
    }
  }, [props.open])

  const set = <K extends keyof EditableSettings>(key: K, value: EditableSettings[K]) =>
    setDraft((d) => ({ ...d, [key]: value }))

  /** AI 客户端的连接地址：直连就是当前主机名 + 远程端口。 */
  const mcpUrl = useMemo(() => {
    if (typeof window === "undefined") return "/mcp"
    const port = mcp?.remote_port || 8463
    return `http://${window.location.hostname}:${port}/mcp`
  }, [mcp?.remote_port])

  /** 引擎那份缓存的现状，一句话说清：取到没有、什么时候、几条。 */
  const trackerLine = useMemo(() => {
    const c = tracker?.cache
    if (!c || !c.has) {
      return "引擎还没取过这份列表。打开开关并保存后，它会自己去取一次。"
    }
    if (!c.fetched) {
      const when = c.tried ? fullTimeFromUnix(c.tried) : ""
      return `上次取过但没成功${when ? `（${when}）` : ""}——这个地址在 NAS 上多半连不通，可以点「测一测」看是什么原因。`
    }
    return `上次取到 ${c.count ?? 0} 条（${fullTimeFromUnix(c.fetched)}）`
  }, [tracker])

  const threadNum = Number(draft.max_connections)
  const unlock = Boolean(draft.many_connections)
  const threadBad = !Number.isFinite(threadNum) || threadNum < 1 || threadNum > (unlock ? 128 : 32)
  const kbBad = Boolean(draft.speed_limit_on) && !(Number(draft.speed_limit_kb) >= 1)
  const globalKbBad = Boolean(draft.global_limit_on) && !(Number(draft.global_limit_kb) >= 1)
  const manual = draft.proxy_mode === 3
  const proxyPort = String(draft.proxy_port ?? "").trim()
  const proxyBad =
    manual &&
    (String(draft.proxy_host ?? "").trim() === "" ||
      (proxyPort !== "" && !(Number(proxyPort) >= 1 && Number(proxyPort) <= 65535)))
  const remoteBad =
    Boolean(draft.remote_on) && !(Number(draft.remote_port) >= 1 && Number(draft.remote_port) <= 65535)
  const aria2Bad =
    Boolean(draft.aria2_on) && !(Number(draft.aria2_port) >= 1 && Number(draft.aria2_port) <= 65535)
  const dirBad = downloads.trim() === ""
  // 列表地址留空是合法的（意思是用内置默认地址）；填了就必须是 http/https，
  // 与桥那边的校验同一套，免得点了保存才被打回来。
  const trackerUrl = String(draft.torrent_public_trackers_url ?? "").trim()
  const trackerUrlBad = trackerUrl !== "" && !/^https?:\/\//i.test(trackerUrl)
  // 密码最短 6 位，与桥侧的校验保持一致。
  const webPassShort = webPass !== "" && webPass.length < 6
  // 开着远程却没密码：桥那边会拒绝监听，与其让人以为"点了没反应"，不如当场拦下。
  // 想反过来关掉远程时 draft.remote_on 已经是 false，不会被这条卡住。
  const webPassMissing = Boolean(draft.remote_on) && !draft.remote_pass_set && webPass === ""
  const webPassBad = webPassShort || webPassMissing
  const bad =
    threadBad ||
    kbBad ||
    globalKbBad ||
    proxyBad ||
    remoteBad ||
    aria2Bad ||
    dirBad ||
    trackerUrlBad ||
    webPassBad

  /** 只把真正改过的项发出去：没动过的设置不该被我们重写。 */
  const patch = useMemo(() => {
    const out: EditableSettings = {}
    for (const key of EDIT_KEYS) {
      if (key === "proxy_pass" || key === "aria2_token") continue
      if (JSON.stringify(draft[key]) !== JSON.stringify(initial[key])) {
        ;(out as Record<string, unknown>)[key as string] = draft[key]
      }
    }
    if (manual && pass !== "") out.proxy_pass = pass
    return out
  }, [draft, initial, pass, manual])

  const changed = Object.keys(patch).length > 0 || downloads.trim() !== downloads0 || webPass !== ""

  // 有未保存改动时开启离开页面提示（宿主不支持时静默）。
  useLeaveTips(props.open && data !== null && changed)

  async function submit() {
    if (bad || busy || props.readOnly) return
    setBusy(true)
    setError(null)
    try {
      const moved = downloads.trim() !== downloads0
      // 密码单独传：它不进 settings 那包（那包里只放能从服务端读回来的项）。
      const result = await saveSettings(
        patch,
        moved ? downloads.trim() : undefined,
        true,
        webPass === "" ? undefined : webPass
      )
      if (result.restart === false) {
        props.onSaved(result.note ?? "已保存，引擎没在跑，下次启动生效", "warn")
      } else {
        props.onSaved("已保存，引擎重启完成", "ok")
      }
      props.onOpenChange(false)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "保存失败")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={(v) => !busy && props.onOpenChange(v)}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>设置</DialogTitle>
          <DialogDescription>
            保存后会重启引擎几秒钟，正在下载的任务随后会自己接着下。
          </DialogDescription>
        </DialogHeader>

        {data === null && error === null && (
          <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
            <Loader2 className="animate-spin" />
            正在读取设置…
          </div>
        )}

        {data !== null && (
          <div className="flex min-h-0 flex-col gap-2 md:flex-row">
            {/* 左边一列页签：和主界面的侧栏一个观感。窄屏放不下 104 像素的竖栏，
                改成顶部一排横向可滑动的页签。 */}
            <nav className="scroll-thin flex shrink-0 gap-1 overflow-x-auto pb-1 md:w-[104px] md:flex-col md:gap-0.5 md:overflow-visible md:pb-0">
              {TABS.map((t) => {
                const Icon = t.icon
                const active = tab === t.key
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => setTab(t.key)}
                    className={
                      "flex h-8 w-auto shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] whitespace-nowrap outline-none transition-colors md:w-full " +
                      (active
                        ? "bg-primary font-medium text-primary-foreground"
                        : "text-foreground/85 hover:bg-accent hover:text-accent-foreground")
                    }
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="truncate">{t.label}</span>
                  </button>
                )
              })}
            </nav>

            <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pr-0.5">
              {tab === "general" && (
                <div className="flex flex-col gap-2.5">
                  <Card title="重名文件">
                    <div className="flex items-center gap-2">
                      <Label className="shrink-0 text-[13px]">同名时</Label>
                      <Select
                        value={String(draft.duplicate_action ?? 0)}
                        onValueChange={(v) => set("duplicate_action", Number(v))}
                      >
                        <SelectTrigger className="h-8 w-full text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="0">询问（无人可问时自动改名）</SelectItem>
                          <SelectItem value="1">自动改名，两个都留下</SelectItem>
                          <SelectItem value="2">直接覆盖原文件</SelectItem>
                          <SelectItem value="3">下过的就跳过，没下完的接着下</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </Card>

                  <Card
                    title="用户代理"
                    hint="有些站点会拒绝奇怪的 UA；留空就用引擎自己的。"
                  >
                    <Input
                      value={draft.user_agent ?? ""}
                      onChange={(e) => set("user_agent", e.target.value)}
                      placeholder="留空＝自动"
                      className="h-8 w-full rounded-lg font-mono text-[11px]"
                    />
                  </Card>
                </div>
              )}

              {tab === "location" && (
                <div className="flex flex-col gap-2.5">
                  <Card
                    title="下载保存位置"
                    hint="文件最终落在这里。增删已授权目录用「管理授权目录」；点「选择」打开飞牛的文件管理器，挑中的目录当场授权给本应用。"
                  >
                    <div className="flex items-center gap-1.5">
                      <div
                        className="min-w-0 flex-1 truncate rounded-lg border bg-muted/40 px-2 py-1.5 font-mono text-[11px]"
                        title={downloads}
                      >
                        {downloads || "（还没选）"}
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
                          className={cn(
                            "text-[11px]",
                            pickNote.kind === "error" ? "text-destructive" : "text-muted-foreground"
                          )}
                        >
                          {pickNote.text}
                        </p>
                      </div>
                    )}
                    {dirBad && <p className="mt-1.5 text-[11px] text-destructive">要先选一个目录</p>}
                    {downloads !== downloads0 && (
                      <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                        已改动
                        <Hint text="保存后新的下载会落在新位置；已经下好的文件不会被搬动。" />
                      </span>
                    )}
                    <AppSettingLink />
                  </Card>

                  <Card
                    title="分类子文件夹"
                    hint="不勾选时，按分类各建一个子文件夹（视频、音乐、文档…），和桌面版一样。"
                  >
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.one_folder)}
                        onCheckedChange={(v) => set("one_folder", v === true)}
                      />
                      所有下载都放进上面这个文件夹
                    </label>
                  </Card>
                </div>
              )}

              {tab === "connection" && (
                <div className="flex flex-col gap-2.5">
                  <Card title="每个文件的连接数">
                    <div className="flex items-center gap-2">
                      <Label htmlFor="set-threads" className="shrink-0 text-[13px]">
                        线程数
                      </Label>
                      <Input
                        id="set-threads"
                        type="number"
                        min={1}
                        max={unlock ? 128 : 32}
                        value={String(draft.max_connections ?? 32)}
                        onChange={(e) => set("max_connections", Number(e.target.value))}
                        className="h-8 w-24 rounded-lg text-[13px]"
                        aria-invalid={threadBad}
                      />
                      <span className="text-[11px] text-muted-foreground">
                        {threadBad ? `要在 1–${unlock ? 128 : 32} 之间` : "默认 32"}
                      </span>
                    </div>
                    <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={unlock}
                        onCheckedChange={(v) => {
                          const on = v === true
                          set("many_connections", on)
                          // 关掉解锁时把超限值收回来。
                          if (!on && Number(draft.max_connections) > 32) {
                            set("max_connections", 32)
                          }
                        }}
                      />
                      允许超过 32 个连接
                    </label>
                  </Card>

                  <Card
                    title="种子 tracker 列表"
                    hint={
                      <div className="space-y-1">
                        <p>打开后给新加的种子补公共 tracker，冷门种子更容易找到人。</p>
                        <p>
                          只对 .torrent 生效：磁力在解析阶段只认链接自带的 tracker 与 DHT。列表每天取一次，取不到就沿用上次那份。
                        </p>
                      </div>
                    }
                  >
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.torrent_public_trackers)}
                        onCheckedChange={(v) => set("torrent_public_trackers", v === true)}
                      />
                      自动补公共 tracker
                    </label>

                    <div className="mt-2.5 flex items-center gap-2">
                      <Label htmlFor="set-tracker-url" className="shrink-0 text-[13px]">
                        列表地址
                      </Label>
                      <Input
                        id="set-tracker-url"
                        value={String(draft.torrent_public_trackers_url ?? "")}
                        placeholder={tracker?.default ?? "留空就用内置的默认地址"}
                        onChange={(e) => set("torrent_public_trackers_url", e.target.value)}
                        className="h-8 min-w-0 flex-1 rounded-lg font-mono text-[11px]"
                        aria-invalid={trackerUrlBad}
                        spellCheck={false}
                      />
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-[11.5px]"
                        disabled={trackerUrl === ""}
                        onClick={() => {
                          set("torrent_public_trackers_url", "")
                          setTrackerNote(null)
                        }}
                      >
                        恢复默认
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-[11.5px]"
                        disabled={trackerBusy || trackerUrlBad}
                        onClick={() => void testTracker()}
                      >
                        {trackerBusy ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <RotateCw className="size-3" />
                        )}
                        测一测
                      </Button>
                      <span className="text-[11px] text-muted-foreground">
                        {trackerUrlBad ? "要以 http:// 或 https:// 开头" : ""}
                      </span>
                    </div>

                    <div className="mt-2 space-y-1 text-[11px] leading-relaxed text-muted-foreground">
                      <p>{trackerLine}</p>
                      {trackerNote && (
                        <p
                          className={
                            trackerNote.kind === "error"
                              ? "break-all text-destructive"
                              : "break-all text-muted-foreground"
                          }
                        >
                          {trackerNote.text}
                        </p>
                      )}
                    </div>
                  </Card>
                </div>
              )}

              {tab === "speed" && (
                <div className="flex flex-col gap-2.5">
                  <Card title="单个文件限速" hint="默认关闭，也就是不限速。">
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.speed_limit_on)}
                        onCheckedChange={(v) => set("speed_limit_on", v === true)}
                      />
                      开启
                    </label>
                    <div className="mt-2 flex items-center gap-2">
                      <Label htmlFor="set-kb" className="shrink-0 text-[13px]">
                        最大速度
                      </Label>
                      <Input
                        id="set-kb"
                        type="number"
                        min={1}
                        value={String(draft.speed_limit_kb ?? 512)}
                        onChange={(e) => set("speed_limit_kb", Number(e.target.value))}
                        disabled={!draft.speed_limit_on}
                        className="h-8 w-24 rounded-lg text-[13px]"
                        aria-invalid={kbBad}
                      />
                      <span className="text-[11px] text-muted-foreground">KB/秒</span>
                    </div>
                    <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.limiter_on_startup)}
                        onCheckedChange={(v) => set("limiter_on_startup", v === true)}
                      />
                      每次启动都先按这个速度跑
                    </label>
                  </Card>

                  <Card title="全部下载合计" hint="所有任务加起来不超过这个数，NAS 上更稳妥。">
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.global_limit_on)}
                        onCheckedChange={(v) => set("global_limit_on", v === true)}
                      />
                      开启
                    </label>
                    <div className="mt-2 flex items-center gap-2">
                      <Label htmlFor="set-gkb" className="shrink-0 text-[13px]">
                        合计上限
                      </Label>
                      <Input
                        id="set-gkb"
                        type="number"
                        min={1}
                        value={String(draft.global_limit_kb ?? 2048)}
                        onChange={(e) => set("global_limit_kb", Number(e.target.value))}
                        disabled={!draft.global_limit_on}
                        className="h-8 w-24 rounded-lg text-[13px]"
                        aria-invalid={globalKbBad}
                      />
                      <span className="text-[11px] text-muted-foreground">KB/秒</span>
                    </div>
                  </Card>
                </div>
              )}

              {tab === "proxy" && (
                <div className="flex flex-col gap-2.5">
                  <Card title="代理" hint="只影响这台 NAS 上的下载，不影响飞牛本身。">
                    {/* 这张卡片五行（用法/类型/地址/用户名/密码）要左边缘对齐，所以标签取固定宽度。
                        宽度按最宽的那个「用户名」定：13 像素字号下三个字约 39 像素，给到 48 像素
                        刚好容下、还剩一点余量。以前写的是 96 像素，结果「用法」两个字只占 26 像素，
                        文字和下拉框之间空出 78 像素，看着像两件事——这就是用户说的「隔得太远」。 */}
                    <div className="flex items-center gap-2">
                      <Label className="w-12 shrink-0 text-[13px]">用法</Label>
                      <Select
                        value={String(draft.proxy_mode ?? 0)}
                        onValueChange={(v) => set("proxy_mode", Number(v))}
                      >
                        <SelectTrigger className="h-8 w-full text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="0">不用代理</SelectItem>
                          <SelectItem value="3">手动填写</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    {manual && (
                      <div className="mt-2.5 flex flex-col gap-2.5">
                        <div className="flex items-center gap-2">
                          <Label className="w-12 shrink-0 text-[13px]">类型</Label>
                          <Select
                            value={draft.proxy_kind ?? "http"}
                            onValueChange={(v) => set("proxy_kind", v)}
                          >
                            <SelectTrigger className="h-8 w-full text-[13px]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="http">HTTP</SelectItem>
                              <SelectItem value="https">HTTPS</SelectItem>
                              <SelectItem value="socks5">SOCKS5</SelectItem>
                              <SelectItem value="socks4">SOCKS4</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex items-center gap-2">
                          <Label htmlFor="proxy-host" className="w-12 shrink-0 text-[13px]">
                            地址
                          </Label>
                          <Input
                            id="proxy-host"
                            value={draft.proxy_host ?? ""}
                            onChange={(e) => set("proxy_host", e.target.value)}
                            placeholder="192.168.1.10"
                            className="h-8 min-w-0 flex-1 rounded-lg font-mono text-[12px]"
                            aria-invalid={proxyBad && (draft.proxy_host ?? "") === ""}
                          />
                          <Input
                            value={draft.proxy_port ?? ""}
                            onChange={(e) => set("proxy_port", e.target.value)}
                            placeholder="端口"
                            className="h-8 w-20 shrink-0 rounded-lg font-mono text-[12px]"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <Label className="w-12 shrink-0 text-[13px]">用户名</Label>
                          <Input
                            value={draft.proxy_user ?? ""}
                            onChange={(e) => set("proxy_user", e.target.value)}
                            placeholder="不需要就留空"
                            className="h-8 min-w-0 flex-1 rounded-lg text-[12px]"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <Label className="w-12 shrink-0 text-[13px]">密码</Label>
                          <Input
                            type="password"
                            value={pass}
                            onChange={(e) => setPass(e.target.value)}
                            placeholder={
                              draft.proxy_pass_set ? "已保存，留空则不改" : "不需要就留空"
                            }
                            className="h-8 min-w-0 flex-1 rounded-lg text-[12px]"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-24 text-[12px]">
                          <label className="flex cursor-pointer items-center gap-1.5">
                            <Checkbox
                              checked={Boolean(draft.proxy_http)}
                              onCheckedChange={(v) => set("proxy_http", v === true)}
                            />
                            HTTP
                          </label>
                          <label className="flex cursor-pointer items-center gap-1.5">
                            <Checkbox
                              checked={Boolean(draft.proxy_https)}
                              onCheckedChange={(v) => set("proxy_https", v === true)}
                            />
                            HTTPS
                          </label>
                          <label className="flex cursor-pointer items-center gap-1.5">
                            <Checkbox
                              checked={Boolean(draft.proxy_ftp)}
                              onCheckedChange={(v) => set("proxy_ftp", v === true)}
                            />
                            FTP
                          </label>
                        </div>
                        {(draft.proxy_kind === "socks5" || draft.proxy_kind === "socks4") && (
                          <label className="flex cursor-pointer items-center gap-2 pl-24 text-[12px] text-foreground/90">
                            <Checkbox
                              checked={Boolean(draft.proxy_remote_dns)}
                              onCheckedChange={(v) => set("proxy_remote_dns", v === true)}
                            />
                            域名也交给代理解析
                          </label>
                        )}
                        {proxyBad && (
                          <p className="pl-24 text-[11px] text-destructive">
                            地址要填；端口留空默认 8080，填了要在 1–65535
                          </p>
                        )}
                      </div>
                    )}
                  </Card>
                </div>
              )}

              {tab === "remote" && (
                <div className="flex flex-col gap-2.5">
                  <Card
                    title="远程访问"
                    hint="打开后，同一局域网里的手机、平板、电脑用浏览器打开下面的地址，输一次密码，就能得到和飞牛窗口一样的界面，不用装客户端。没设密码时不会真的开放。"
                  >
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.remote_on)}
                        onCheckedChange={(v) => set("remote_on", v === true)}
                      />
                      允许从别的设备打开
                    </label>

                    {/* 密码是这道门的唯一一把锁：桥那边没密码就根本不会监听。 */}
                    <div className="mt-2 flex items-center gap-2">
                      <Label htmlFor="set-webpass" className="shrink-0 text-[13px]">
                        访问密码
                      </Label>
                      <Input
                        id="set-webpass"
                        type="password"
                        autoComplete="new-password"
                        value={webPass}
                        onChange={(e) => setWebPass(e.target.value)}
                        placeholder={draft.remote_pass_set ? "已设置，留空则不改" : "至少 6 位"}
                        className="h-8 flex-1 rounded-lg text-[13px]"
                        aria-invalid={webPassBad}
                      />
                    </div>
                    {webPassShort && (
                      <p className="pl-24 text-[11px] text-destructive">密码至少 6 位</p>
                    )}
                    {webPassMissing && (
                      <p className="pl-24 text-[11px] text-destructive">
                        要打开远程访问，先在这里设一个密码
                      </p>
                    )}

                    <div className="mt-2 flex items-center gap-2">
                      <Label htmlFor="set-rport" className="shrink-0 text-[13px]">
                        端口
                      </Label>
                      <Input
                        id="set-rport"
                        type="number"
                        min={1}
                        max={65535}
                        value={String(draft.remote_port ?? 8463)}
                        onChange={(e) => set("remote_port", Number(e.target.value))}
                        disabled={!draft.remote_on}
                        className="h-8 w-24 rounded-lg text-[13px]"
                        aria-invalid={remoteBad}
                      />
                      <span className="text-[11px] text-muted-foreground">默认 8463</span>
                    </div>

                    {/* 地址直接给出，不用自己拼 IP 与端口。 */}
                    {draft.remote_on && (
                      <div className="mt-2.5 border-t pt-2.5">
                        {data?.info.remote?.urls.length ? (
                          <div className="flex flex-col gap-1.5">
                            {data.info.remote.urls.map((u) => (
                              <div key={u} className="flex items-center gap-1.5">
                                <a
                                  href={u}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2 py-1.5 font-mono text-[13px] text-primary hover:underline"
                                  title={u}
                                >
                                  {u}
                                </a>
                                <a
                                  href={u}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex h-8 shrink-0 items-center rounded-lg border px-2.5 text-[13px] text-foreground hover:bg-accent"
                                >
                                  打开
                                </a>
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  className="shrink-0 rounded-md"
                                  aria-label="复制地址"
                                  onClick={() => void copyWithToast(u, "地址已复制")}
                                >
                                  <Copy />
                                </Button>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[11px] text-muted-foreground">
                            {data?.info.remote?.error ?? "改完点保存，端口开起来后这里会出现地址。"}
                          </p>
                        )}
                        {data?.info.remote?.urls.some((u) => u.startsWith("https:")) && (
                          <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                            https 用自签证书
                            <Hint
                              label="https 的说明"
                              text="http 与 https 是同一个界面。https 用自签证书，浏览器会提示不受信任，点「继续前往」即可。"
                            />
                          </span>
                        )}
                      </div>
                    )}

                    {draft.remote_on && (
                      <div className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <TriangleAlert className="size-3 shrink-0" />
                        <span>密码是这道门唯一的锁，设长一点</span>
                        <Hint
                          label="远程管理的注意事项"
                          text={
                            <div className="flex flex-col gap-1.5">
                              <span>知道密码的人都能看到、添加、删除你的下载，所以密码要设长一点。</span>
                              <span>
                                忘了密码就从飞牛的窗口回到这一页重设一个；改完密码后，别的设备上已经登录的页面会失效，要重新输一次。
                              </span>
                              <span>
                                打不开时确认两件事：地址要带端口，默认{" "}
                                <span className="font-mono">8463</span>，只输{" "}
                                <span className="font-mono">192.168.x.x</span> 会打到别的服务；NAS
                                防火墙要放行该端口。用 https 时浏览器会拦一次证书，点「继续前往」即可。
                              </span>
                            </div>
                          }
                        />
                      </div>
                    )}
                  </Card>

                  <Card
                    title="aria2 兼容接口"
                    hint="AriaNg、下载脚本可以按 aria2 的协议直接把任务交给这里。"
                  >
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.aria2_on)}
                        onCheckedChange={(v) => set("aria2_on", v === true)}
                      />
                      打开这个接口
                    </label>
                    <div className="mt-2 flex items-center gap-2">
                      <Label htmlFor="set-aport" className="shrink-0 text-[13px]">
                        端口
                      </Label>
                      <Input
                        id="set-aport"
                        type="number"
                        min={1}
                        max={65535}
                        value={String(draft.aria2_port ?? 6800)}
                        onChange={(e) => set("aria2_port", Number(e.target.value))}
                        disabled={!draft.aria2_on}
                        className="h-8 w-24 rounded-lg text-[13px]"
                        aria-invalid={aria2Bad}
                      />
                      <span className="text-[11px] text-muted-foreground">默认 6800</span>
                    </div>
                    <label className="mt-2.5 flex cursor-pointer items-center gap-2 pl-24 text-[12px] text-foreground/90">
                      <Checkbox
                        checked={Boolean(draft.aria2_network)}
                        disabled={!draft.aria2_on}
                        onCheckedChange={(v) => set("aria2_network", v === true)}
                      />
                      局域网里其他设备也能连
                    </label>
                    {draft.aria2_on && data?.settings.aria2_token && (
                      <div className="mt-2 flex items-center gap-1.5 pl-24">
                        <span className="shrink-0 text-[11px] text-muted-foreground">令牌</span>
                        <div className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-1.5 py-1 font-mono text-[11px]">
                          {data.settings.aria2_token}
                        </div>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="shrink-0 rounded-md"
                          aria-label="复制令牌"
                          onClick={() =>
                            void copyWithToast(data.settings.aria2_token ?? "", "令牌已复制")
                          }
                        >
                          <Copy />
                        </Button>
                      </div>
                    )}
                    {draft.aria2_on && !data?.settings.aria2_token && (
                      <span className="mt-2 flex items-center gap-1 pl-24 text-[11px] text-muted-foreground">
                        令牌还没生成
                        <Hint text="保存后引擎会自己生成一个令牌，这里就能看到。" />
                      </span>
                    )}
                  </Card>
                </div>
              )}

              {tab === "ai" && (
                <div className="flex flex-col gap-2.5">
                  <Card
                    title="服务地址"
                    hint="把地址和令牌填进支持 MCP 的 AI 客户端（Claude Desktop、Cursor 等）。这个地址走局域网端口，要先把上面「远程访问」的开关打开并保存；从飞牛网关打开本页时，也可以直接用「当前页面地址 + mcp」。"
                  >
                    <div className="flex items-center gap-1.5">
                      <Label className="shrink-0 text-[13px]">地址</Label>
                      <code
                        className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2 py-1.5 font-mono text-[12px] text-foreground/90"
                        title={mcpUrl}
                      >
                        {mcpUrl}
                      </code>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="shrink-0 rounded-md"
                        aria-label="复制地址"
                        onClick={() => void copyWithToast(mcpUrl, "MCP 地址已复制")}
                      >
                        <Copy />
                      </Button>
                    </div>
                  </Card>

                  <Card
                    title="访问令牌"
                    hint="AI 客户端凭这张令牌访问，和网页密码互不影响。吊销它不影响你自己登录网页。没发过令牌时客户端连不上，先点「生成令牌」。"
                  >
                    {mcp?.enabled ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center gap-2 text-[13px]">
                          <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="text-foreground/90">已启用</span>
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                            {mcp.hint}…
                          </code>
                        </div>
                        {mcpToken && (
                          <div className="flex items-center gap-1.5">
                            <Input
                              readOnly
                              value={mcpToken}
                              aria-label="完整令牌"
                              className="h-8 flex-1 rounded-lg font-mono text-[11px]"
                              onFocus={(e) => e.currentTarget.select()}
                            />
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              className="shrink-0 rounded-md"
                              aria-label="复制令牌"
                              onClick={() => void copyWithToast(mcpToken, "令牌已复制")}
                            >
                              <Copy />
                            </Button>
                          </div>
                        )}
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={mcpBusy}
                            onClick={() => void genMcp()}
                          >
                            {mcpBusy ? (
                              <Loader2 className="animate-spin" />
                            ) : (
                              <RotateCw />
                            )}
                            重新生成
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            disabled={mcpBusy}
                            onClick={() => void dropMcp()}
                          >
                            吊销
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] text-muted-foreground">还没有令牌</span>
                        <Button
                          size="sm"
                          className="w-fit"
                          disabled={mcpBusy}
                          onClick={() => void genMcp()}
                        >
                          {mcpBusy ? <Loader2 className="animate-spin" /> : <KeyRound />}
                          生成令牌
                        </Button>
                      </div>
                    )}
                    {mcpNote && (
                      <p className="mt-1.5 text-[11px] leading-snug text-primary">{mcpNote}</p>
                    )}
                  </Card>

                  <Card
                    title="可用工具"
                    hint="这些动作都由这张令牌授权，随时可以吊销；删除会连文件一起删。"
                  >
                    <div className="flex flex-wrap gap-1.5">
                      {[
                        "查任务",
                        "加下载",
                        "暂停 / 继续",
                        "移除 / 删除",
                        "队列开关",
                        "连接明细",
                      ].map((t) => (
                        <span
                          key={t}
                          className="rounded-md border bg-background/60 px-1.5 py-0.5 text-[11px] text-foreground/80"
                        >
                          {t}
                        </span>
                      ))}
                    </div>
                  </Card>
                </div>
              )}

              {tab === "about" && data && (
                <div className="flex flex-col gap-2.5">
                  {/* 开源声明放在「关于」的第一位：用户要求显眼，不能压到最底下。 */}
                  <OpenSourceCard />
                  {/* 诊断入口放在这里而不是只藏在地址栏：出问题的地方往往就是没有地址栏的地方
                      （飞牛 App 里的内嵌页面），只能从界面里点进去。 */}
                  <Card
                    title="界面诊断"
                    hint="屏幕上的排布跟预期不一样时用这个：会把视口尺寸、像素比、手指判据、实际列宽和样式能力逐项列出来，截图或复制出来就能定位。"
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 rounded-lg"
                      onClick={() => {
                        // 带 ?diag=1 原地重载：面板量的必须就是这一页的真实布局，
                        // 另开一页量到的是另一个窗口。
                        const u = new URL(window.location.href)
                        u.searchParams.set("diag", "1")
                        window.location.replace(u.toString())
                      }}
                    >
                      打开诊断面板
                    </Button>
                  </Card>
                  <Card
                    title="这台机器"
                    hint="这是飞牛原生应用里的一个页面，背后是完整的 Mister 下载引擎在跑。页面只管操作，不参与下载本身。"
                  >
                    <dl className="flex flex-col gap-1.5 text-[12px]">
                      <Row label="版本" value={data.info.version || "（未知）"} />
                      <Row label="下载目录" value={downloads0 || "（未设置）"} />
                      <Row label="数据目录" value={data.info.data_dir} />
                      <Row
                        label="引擎进程"
                        value={data.info.pid ? String(data.info.pid) : "没在跑"}
                      />
                    </dl>
                  </Card>
                </div>
              )}
            </div>
          </div>
        )}

        {error && <p className="shrink-0 text-[12px] text-destructive">{error}</p>}

        <DialogFooter className="shrink-0">
          {data !== null && (
            <span className="mr-auto text-[11px] text-muted-foreground">
              {props.readOnly
                ? "当前账号不是管理员，只能查看"
                : changed
                  ? "有改动，点右边保存才生效"
                  : "没有改动"}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => props.onOpenChange(false)}
            disabled={busy}
          >
            取消
          </Button>
          <Button
            size="sm"
            onClick={() => void submit()}
            disabled={busy || data === null || bad || !changed || props.readOnly}
            title={props.readOnly ? "当前账号不是管理员，不能改设置" : undefined}
          >
            {busy ? <Loader2 className="animate-spin" /> : changed ? <RotateCw /> : <Check />}
            {busy ? "保存中…" : "重启并保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Card({
  title,
  hint,
  children,
}: {
  title: string
  hint?: ReactNode
  children: ReactNode
}) {
  // 说明收进标题旁的小圆点，鼠标移上去才展开。
  // 以前是把整段灰字铺在标题下面，一屏四五段，看着很乱。
  return (
    <section className="rounded-lg border bg-muted/30 p-3">
      <HintTitle title={title} text={hint} />
      <div className="mt-2">{children}</div>
    </section>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 gap-2">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/90" title={value}>
        {value}
      </dd>
    </div>
  )
}
