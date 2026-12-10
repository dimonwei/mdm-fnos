import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { toast, Toaster } from "sonner"
import { AddDialog } from "@/components/add-dialog"
import { CategoryRail } from "@/components/category-rail"
import { DownloadList } from "@/components/download-list"
import { MobileFilters } from "@/components/mobile-filters"
import { StatusBar } from "@/components/status-bar"
import { Toolbar } from "@/components/toolbar"
import { SetupWizard } from "@/components/setup-wizard"
import { LoginGate } from "@/components/login-gate"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Checkbox } from "@/components/ui/checkbox"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useLibrary } from "@/hooks/use-library"
import { useViewer } from "@/hooks/use-viewer"
import { ApiError, fetchAuth, fetchSetup, type ActAnswer, type AuthState, type ListAnswer } from "@/lib/api"
import { categoryLabel } from "@/lib/format"
import { setWindowTitle } from "@/lib/host"
import { applyFilter, mainQueue, STATUS_FILTERS, type ViewFilter } from "@/lib/view"

/**
 * 设置页和开源声明按需加载。
 *
 * 设置页有 1200 多行，是主包里最重的一块，而它只在用户点「设置」时才用得上；
 * 开源声明整篇 GPL 全文也塞在主包里。这两块拆出去，首屏要解析的脚本少了，
 * 手机上打开的第一下明显轻。
 *
 * 「添加下载」不拆：那是常用动作，拆了反而要多等一次网络往返，
 * 用户点开时的那一下延迟比首屏那几十毫秒更要紧。
 */
const SettingsDialog = lazy(() =>
  import("@/components/settings-dialog").then((m) => ({ default: m.SettingsDialog }))
)
const OpenSourceDialog = lazy(() =>
  import("@/components/open-source-notice").then((m) => ({ default: m.OpenSourceDialog }))
)

const APP_TITLE = "MDM下载器"

/** 只读态点了删除类动作时的说明。 */
const READ_ONLY_DELETE = "当前账号不是管理员，只能查看，不能删除任务"

const EMPTY_LIST: ListAnswer = {
  downloads: [],
  speed: 0,
  queues: [],
  categories: [],
  free: null,
}

/**
 * 门：先问一句这个入口要不要密码。
 * 走飞牛网关时答案是"不要"（飞牛已经登录过），直接进；从局域网直接打开 IP:端口
 * 时答案是"要"，先画密码框。
 */
export default function App() {
  const [auth, setAuth] = useState<AuthState | null>(null)

  useEffect(() => {
    let gone = false
    fetchAuth()
      .then((s) => {
        if (!gone) setAuth(s)
      })
      .catch(() => {
        // 问不出来（桥还没起、或是没这个接口的旧版）：按"不需要密码"放行。
        // 宁可让老环境照常能用，也不把人挡在一个永远进不去的框前。
        if (!gone) setAuth({ need: false, authed: true, locked: false })
      })
    return () => {
      gone = true
    }
  }, [])

  if (auth === null) {
    return (
      <div className="app-canvas flex h-full items-center justify-center">
        <p className="text-[13px] text-muted-foreground">正在连接…</p>
      </div>
    )
  }
  if (auth.need && !auth.authed) {
    return <LoginGate onDone={() => setAuth({ ...auth, authed: true })} />
  }
  return <Main />
}

function Main() {
  const { list, conn, error, refresh, act, add } = useLibrary()
  // 非管理员：删除与保存设置禁用；添加任务桥没拦，保持可用。
  const { readOnly } = useViewer()
  const data = list ?? EMPTY_LIST

  const [filter, setFilter] = useState<ViewFilter>({ status: "all", category: "all", search: "" })
  const [selected, setSelected] = useState<number[]>([])
  const [anchor, setAnchor] = useState<number | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteFiles, setDeleteFiles] = useState(false)
  /** 状态栏开源声明弹窗。 */
  const [licenseOpen, setLicenseOpen] = useState(false)
  /** 按需加载的两块：打开过一次就一直挂着，免得关窗时退场动画来不及播。 */
  const [settingsMounted, setSettingsMounted] = useState(false)
  const [licenseMounted, setLicenseMounted] = useState(false)
  /** 初始化是否已完成；null 表示还没问出来。 */
  const [setupNeeded, setSetupNeeded] = useState<boolean | null>(null)

  // 第一次点开才挂载（挂上就不再摘，否则关窗的淡出动画会被打断）。
  useEffect(() => {
    if (settingsOpen) setSettingsMounted(true)
  }, [settingsOpen])
  useEffect(() => {
    if (licenseOpen) setLicenseMounted(true)
  }, [licenseOpen])

  // 空闲时先把这两块取回来：首屏不背它们，但第一次点开时也不用等。
  useEffect(() => {
    const id = window.setTimeout(() => {
      void import("@/components/settings-dialog")
      void import("@/components/open-source-notice")
    }, 800)
    return () => window.clearTimeout(id)
  }, [])

  useEffect(() => {
    let gone = false
    fetchSetup()
      .then((s) => {
        if (!gone) setSetupNeeded(s.needed)
      })
      .catch(() => {
        // 读不到就按已做过处理，不把人挡在向导前。
        if (!gone) setSetupNeeded(false)
      })
    return () => {
      gone = true
    }
  }, [])

  const rows = useMemo(() => applyFilter(data, filter), [data, filter])
  const filtering =
    filter.status !== "all" || filter.category !== "all" || filter.search.trim() !== ""

  // 选中项做成集合：列表每一行都要问"我选没选中"，
  // 用数组的 includes 就是"行数 × 选中数"次比较，全选上千条时是百万级。
  // 集合是"选中数"一次建好、每行 O(1) 查。
  const selectedSet = useMemo(() => new Set(selected), [selected])

  // 窗口标题跟随当前视图。
  const pageTitle = useMemo(() => {
    if (settingsOpen) return "设置"
    if (addOpen) return "添加任务"
    const category =
      filter.category === "all"
        ? ""
        : categoryLabel(
            filter.category,
            data.categories.find((c) => c.key === filter.category)?.name
          )
    if (category) return `${category} · ${APP_TITLE}`
    const status = STATUS_FILTERS.find((s) => s.key === filter.status)?.label
    if (filter.status !== "all" && status) return `${status} · ${APP_TITLE}`
    return APP_TITLE
  }, [settingsOpen, addOpen, filter.category, filter.status, data.categories])

  useEffect(() => {
    void setWindowTitle(pageTitle)
  }, [pageTitle])

  // 丢掉已经不存在的选中项。
  useEffect(() => {
    if (selected.length === 0) return
    const alive = new Set(data.downloads.map((d) => d.id))
    const kept = selected.filter((id) => alive.has(id))
    if (kept.length !== selected.length) setSelected(kept)
  }, [data.downloads, selected])

  const onSelect = useCallback(
    (id: number, mode: "single" | "toggle" | "range") => {
      if (mode === "single") {
        setSelected([id])
        setAnchor(id)
        return
      }
      if (mode === "toggle") {
        setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
        setAnchor(id)
        return
      }
      // 区间：从锚点按当前视图顺序连选。
      const ids = rows.map((r) => r.id)
      const from = anchor === null ? id : anchor
      const a = ids.indexOf(from)
      const b = ids.indexOf(id)
      if (a < 0 || b < 0) {
        setSelected([id])
        setAnchor(id)
        return
      }
      const [lo, hi] = a < b ? [a, b] : [b, a]
      setSelected(ids.slice(lo, hi + 1))
    },
    [rows, anchor]
  )

  const onSelectAll = useCallback(
    (all: boolean) => {
      setSelected(all ? rows.map((r) => r.id) : [])
      setAnchor(all && rows.length > 0 ? rows[0].id : null)
    },
    [rows]
  )

  /** 执行动作并把结果告诉用户（含被跳过的）。 */
  const runAction = useCallback(
    async (action: "pause" | "start" | "remove" | "delete", ids: number[]) => {
      // 只读态兜底：菜单与快捷键之外的入口也给出可读的话。
      if (readOnly && (action === "remove" || action === "delete")) {
        toast.error(READ_ONLY_DELETE)
        return
      }
      if (ids.length === 0) {
        toast("请先选择任务")
        return
      }
      try {
        const answer: ActAnswer = await act(action, ids)
        const done = answer.done?.length ?? 0
        const skipped = answer.skipped ?? []
        const verb =
          action === "pause"
            ? "已暂停"
            : action === "start"
              ? "已开始"
              : action === "remove"
                ? "已从列表移除"
                : "已删除"
        if (skipped.length === 0) {
          toast.success(`${verb} ${done} 项`)
        } else {
          toast.warning(
            `${verb} ${done} 项，${skipped.length} 项未能执行：${skipped[0]?.why ?? ""}`
          )
        }
        setSelected([])
        setAnchor(null)
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "操作失败")
      }
    },
    [act, readOnly]
  )

  const toggleQueue = useCallback(async () => {
    const q = mainQueue(data)
    if (!q) {
      toast.error("引擎还没有队列信息")
      return
    }
    try {
      await act(q.running ? "stop_queue" : "start_queue", [])
      toast.success(q.running ? "已暂停全部下载" : "已开始全部下载")
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "操作失败")
    }
  }, [act, data])

  // 快捷键；输入框里不抢。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      // 焦点在按钮、链接、菜单项上时，空格/Delete 是那个控件自己的事。
      // 不排掉的话，按空格会同时点一次按钮、又发一次暂停，两个动作叠在一起。
      const onControl =
        target !== null &&
        target.closest(
          'button, a[href], [role="button"], [role="menuitem"], [role="menuitemcheckbox"]'
        ) !== null

      if (e.key === "Escape" && !typing) {
        setSelected([])
        return
      }

      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault()
        setAddOpen(true)
        return
      }
      if (mod && e.key === ",") {
        e.preventDefault()
        setSettingsOpen(true)
        return
      }
      // F5 不拦：远程用浏览器打开时，那是"重载页面"的本能，拦了反而没法自救。
      // 刷新列表交给工具栏那个按钮。
      if (typing || onControl) return

      if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault()
        onSelectAll(true)
        return
      }
      if (e.key === "Delete") {
        e.preventDefault()
        if (selected.length > 0) {
          // 只读态先给说明，不弹确认框。
          if (readOnly) {
            toast.error(READ_ONLY_DELETE)
            return
          }
          setDeleteFiles(false)
          setDeleteOpen(true)
        }
        return
      }
      if (e.key === " ") {
        e.preventDefault()
        if (selected.length === 0) return
        const items = data.downloads.filter((d) => selectedSet.has(d.id))
        const anyRunning = items.some((d) => d.status === "Downloading")
        void runAction(anyRunning ? "pause" : "start", selected)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onSelectAll, runAction, selected, selectedSet, data.downloads, readOnly])

  const queueRunning = mainQueue(data)?.running ?? false

  return (
    <TooltipProvider delayDuration={350}>
      {/* 内边距由 .app-canvas 统一给（它还要算手机的安全区），这里别再写 p-2，
          否则两处 padding 打架，安全区就被盖掉了。 */}
      <div className="app-canvas flex h-full gap-2 overflow-hidden">
        <CategoryRail
          list={data}
          filter={filter}
          onChange={(next) => setFilter((f) => ({ ...f, ...next }))}
        />
        {/* 主区：工具栏、列表、状态栏。 */}
        <section className="panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <Toolbar
            selected={selected}
            queueRunning={queueRunning}
            search={filter.search}
            readOnly={readOnly}
            onAdd={() => setAddOpen(true)}
            onPause={() => void runAction("pause", selected)}
            onResume={() => void runAction("start", selected)}
            onDelete={() => {
              if (selected.length === 0) return
              if (readOnly) {
                toast.error(READ_ONLY_DELETE)
                return
              }
              setDeleteFiles(false)
              setDeleteOpen(true)
            }}
            onToggleQueue={() => void toggleQueue()}
            onSearch={(v) => setFilter((f) => ({ ...f, search: v }))}
            onRefresh={() => void refresh()}
            onSettings={() => setSettingsOpen(true)}
          />
          {/* 窄屏：侧栏收起后，筛选改到列表上方这一条 */}
          <MobileFilters
            list={data}
            filter={filter}
            onChange={(next) => setFilter((f) => ({ ...f, ...next }))}
          />
          <DownloadList
            rows={rows}
            selected={selectedSet}
            selectedCount={selected.length}
            readOnly={readOnly}
            onSelect={onSelect}
            onSelectAll={onSelectAll}
            onAction={(action, ids) => void runAction(action, ids)}
            onAdd={() => setAddOpen(true)}
            offline={conn === "down" ? error : null}
            totalAll={data.downloads.length}
            filtering={filtering}
            onClearFilter={() => setFilter({ status: "all", category: "all", search: "" })}
          />
          <StatusBar
            conn={conn}
            error={error}
            list={list}
            shown={rows.length}
            readOnly={readOnly}
            onOpenSource={() => setLicenseOpen(true)}
          />
        </section>
      </div>

      <AddDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        categories={data.categories}
        queues={data.queues}
        defaultCategory={filter.category === "all" ? "" : filter.category}
        onAdd={add}
        onDone={(message, kind) =>
          kind === "ok"
            ? toast.success(message)
            : kind === "warn"
              ? toast.warning(message)
              : toast.error(message)
        }
      />

      {settingsMounted && (
        <Suspense fallback={null}>
          <SettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            readOnly={readOnly}
            onSaved={(message, kind) => {
              if (kind === "ok") toast.success(message)
              else if (kind === "warn") toast.warning(message)
              else toast.error(message)
              // 引擎重启后立刻重取列表。
              void refresh()
            }}
          />
        </Suspense>
      )}

      {/* 与设置页「关于」共用同一个开源声明弹窗。 */}
      {licenseMounted && (
        <Suspense fallback={null}>
          <OpenSourceDialog open={licenseOpen} onOpenChange={setLicenseOpen} />
        </Suspense>
      )}

      {setupNeeded === true && (
        <SetupWizard
          // 非管理员：向导里拦住初始化，不等提交撞 403。
          readOnly={readOnly}
          onDone={(message, kind) => {
            setSetupNeeded(false)
            if (kind === "ok") toast.success(message)
            else if (kind === "warn") toast.warning(message)
            else toast.error(message)
            void refresh()
          }}
        />
      )}

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除 {selected.length} 个任务？</AlertDialogTitle>
            <AlertDialogDescription>
              默认只从列表里移除，已经下载的文件会保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex cursor-pointer items-center gap-2 text-[13px]">
            <Checkbox checked={deleteFiles} onCheckedChange={(v) => setDeleteFiles(v === true)} />
            同时删除已下载的文件（不可恢复）
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDeleteOpen(false)
                void runAction(deleteFiles ? "delete" : "remove", selected)
              }}
              className={deleteFiles ? "bg-destructive text-white hover:bg-destructive/90" : undefined}
            >
              确定删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Toaster position="bottom-right" offset={12} />
    </TooltipProvider>
  )
}
