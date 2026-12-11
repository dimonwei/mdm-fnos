import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { ArrowLeft, Copy, ExternalLink, Info, Loader2, Scale } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { copyWithToast } from "@/lib/clipboard"
import { cn } from "@/lib/utils"

/**
 * 开源声明。GPL-3.0 要求显著写明来源、许可证、改动与源码获取处；
 * 许可证全文随包发在 `<前缀>/licenses/` 下，断网可看。
 */

/** 网关前缀。和 lib/api.ts 里的算法一致：去掉 /index.html 与结尾斜杠。 */
const BASE = (() => {
  const path = window.location.pathname.replace(/\/index\.html$/, "")
  return path.replace(/\/+$/, "")
})()

const REPO = "https://github.com/anefzaoui/misterdownloadmanager"
const HOME = "https://misterdownloadmanager.com"

/**
 * 这份移植版自己的地址。上游是上游，本移植版的源码在下面三处，三边同步发布。
 * 地址集中在这里，界面里只引用，不在各处重复写字符串。
 */
const SELF = {
  name: "MDM 下载器 · 飞牛移植版",
  version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "未知",
  author: "dimonwei",
  profile: "https://github.com/dimonwei",
  repos: [
    { host: "GitHub", href: "https://github.com/dimonwei/mdm-fnos", path: "dimonwei/mdm-fnos" },
    { host: "Gitee", href: "https://gitee.com/dimonwei/mdm-fnos", path: "dimonwei/mdm-fnos" },
    { host: "GitCode", href: "https://gitcode.com/DIMONVIC/mdm-fnos", path: "DIMONVIC/mdm-fnos" },
  ],
}

/** 简介一句话，设置页卡片和完整声明共用，避免两处说法漂移。 */
const SUMMARY =
  "Rust 引擎 + 中间层 + React 界面，支持 HTTP、BT、磁力、队列限速、自动分类与 MCP 接入。"

/**
 * 低于此高度改用贴底抽屉：矮窗口里居中弹窗的滚动区只剩几十像素。
 * 判据用高度而非宽度——飞牛窗口是 1008×509，宽度不小，矮的只有高度。
 */
const DRAWER_MAX_HEIGHT = 640

/** 再矮一点时藏掉描述，把高度留给正文。 */
const COMPACT_MAX_HEIGHT = 420

/** 用 useSyncExternalStore 订阅视口高度，避免在 effect 内同步 setState。 */
function useViewportHeight(): number {
  const subscribe = useCallback((onChange: () => void) => {
    window.addEventListener("resize", onChange)
    return () => window.removeEventListener("resize", onChange)
  }, [])
  return useSyncExternalStore(
    subscribe,
    () => window.innerHeight,
    () => 800
  )
}

type DocKey = "notice" | "gpl" | "apache" | "attribution"

const DOCS: Record<Exclude<DocKey, "notice">, { file: string; title: string; hint: string }> = {
  gpl: {
    file: "GPL-3.0.txt",
    title: "GNU 通用公共许可证 第三版",
    hint: "上游 Mister Download Manager 与本移植版都按这个许可证发布。",
  },
  apache: {
    file: "Apache-2.0.txt",
    title: "Apache License 2.0",
    hint: "BT 下载引擎 rqbit 的许可证，版权 2021 Igor Katson。",
  },
  attribution: {
    file: "ATTRIBUTION.md",
    title: "第三方资源归属清单",
    hint: "上游用到的图标、字体、国家旗标、IP 归属地数据的作者与许可证。",
  },
}

export interface OpenSourceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 完整的开源声明。设置页的「关于」和状态栏都能打开它。 */
export function OpenSourceDialog({ open, onOpenChange }: OpenSourceDialogProps) {
  const [view, setView] = useState<DocKey>("notice")
  const [text, setText] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [copiedSelf, setCopiedSelf] = useState(false)

  // 重新打开时回到第一页。
  useEffect(() => {
    if (!open) return
    setView("notice")
    setText("")
    setError(null)
  }, [open])

  // 点「看全文」才读文件，避免每次开弹窗都拉 35 KB。
  useEffect(() => {
    if (!open || view === "notice") return
    const doc = DOCS[view]
    let gone = false
    setLoading(true)
    setError(null)
    setText("")
    fetch(`${BASE}/licenses/${doc.file}`, { credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.text()
      })
      .then((body) => {
        if (gone) return
        // 有些服务器按 HTML 回错误页，不能当许可证贴出来。
        if (body.trimStart().startsWith("<")) throw new Error("bad-body")
        setText(body)
      })
      .catch(() => {
        if (gone) return
        setError(`读不到 ${doc.file}。它随应用一起装在本地，文件丢了才这样，重装一次应用能恢复。`)
      })
      .finally(() => {
        if (!gone) setLoading(false)
      })
    return () => {
      gone = true
    }
  }, [open, view])

  const copyRepo = useCallback(() => {
    void copyWithToast(REPO, "仓库地址已复制").then((ok) => {
      setCopied(ok)
      if (ok) window.setTimeout(() => setCopied(false), 1800)
    })
  }, [])

  const copySelf = useCallback(() => {
    void copyWithToast(SELF.repos[0].href, "本项目地址已复制").then((ok) => {
      setCopiedSelf(ok)
      if (ok) window.setTimeout(() => setCopiedSelf(false), 1800)
    })
  }, [])

  const doc = view === "notice" ? null : DOCS[view]

  const vh = useViewportHeight()
  const drawer = vh <= DRAWER_MAX_HEIGHT
  const compact = vh < COMPACT_MAX_HEIGHT

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 弹窗高度由 max-h 限制，内部滚动靠 min-h-0 + overflow-hidden。
          抽屉态覆盖基类时 sm: 上也要写一遍 max-w：带变体的基类优先级更高。 */}
      <DialogContent
        className={cn(
          "flex min-h-0 flex-col overflow-hidden",
          drawer
            ? "top-auto bottom-0 h-[calc(100dvh-0.5rem)] max-h-[calc(100dvh-0.5rem)] w-[720px] translate-y-0 gap-2.5 rounded-t-xl rounded-b-none p-3 max-w-[calc(100vw-1rem)] sm:max-w-[calc(100vw-1rem)] data-open:slide-in-from-bottom-4"
            : "max-h-[calc(100dvh-1.5rem)] gap-3 sm:max-w-[560px]"
        )}
      >
        <DialogHeader className="min-w-0">
          <DialogTitle className="flex min-w-0 items-center gap-2">
            {doc ? (
              <>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="-ml-1 shrink-0 rounded-md"
                  aria-label="返回声明"
                  onClick={() => setView("notice")}
                >
                  <ArrowLeft />
                </Button>
                <span className="truncate">{doc.title}</span>
              </>
            ) : (
              <>
                <Scale className="size-4 shrink-0 text-muted-foreground" />
                开源声明
              </>
            )}
          </DialogTitle>
          {/* 矮窗口里描述会占三行，藏掉；仍渲染以保住 Radix 的 aria-describedby。 */}
          <DialogDescription className={compact ? "hidden" : undefined}>
            {doc
              ? doc.hint
              : `${SELF.name} v${SELF.version}，上游是开源项目 Mister Download Manager。`}
          </DialogDescription>
        </DialogHeader>

        {/* 不用 ScrollArea：它的 viewport 依赖 height:100%，父级高度由 flex 决定时会退化而无法滚动。 */}
        <div className="scroll-thin -mx-1 min-h-0 flex-1 overflow-y-auto px-1">
          {view === "notice" ? (
            <div className="flex flex-col gap-2.5 pb-1">
              <Block title="本移植版" hint={SUMMARY}>
                <div className="flex flex-col gap-1.5 text-[12px]">
                  <Line label="名称" value={SELF.name} />
                  <Line label="版本" value={SELF.version} />
                  <LinkLine
                    label="作者"
                    href={SELF.profile}
                    text={`github.com/${SELF.author}`}
                  />
                </div>
                {/* 三处仓库竖排成行，比挤在一个标签列里好读：窄弹窗里行内还能截断。 */}
                <div className="mt-2.5 flex flex-col gap-1">
                  {SELF.repos.map((r) => (
                    <RepoRow key={r.host} host={r.host} href={r.href} path={r.path} />
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2.5 h-7 rounded-lg text-[12px]"
                  onClick={copySelf}
                >
                  <Copy />
                  {copiedSelf ? "本项目地址已复制" : "复制本项目地址"}
                </Button>
              </Block>

              <Block title="上游项目">
                <div className="flex flex-col gap-1.5 text-[12px]">
                  <Line label="名称" value="Mister Download Manager" />
                  <Line label="作者" value="Ahmed Nefzaoui 及贡献者" />
                  <LinkLine label="官网" href={HOME} text="misterdownloadmanager.com" />
                  <LinkLine
                    label="仓库"
                    href={REPO}
                    text="github.com/anefzaoui/misterdownloadmanager"
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2.5 h-7 rounded-lg text-[12px]"
                  onClick={copyRepo}
                >
                  <Copy />
                  {copied ? "仓库地址已复制" : "复制仓库地址"}
                </Button>
              </Block>

              <Block
                title="许可证：GPL-3.0"
                hint="上游按 GNU 通用公共许可证第三版发布，是传染性许可证；本移植版作为衍生作品同样以 GPL-3.0 授权。"
              >
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  你可以自由使用、研究、修改、再分发；但再分发时必须同样开放源码，
                  并保留这份声明与许可证全文。
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2.5 h-7 rounded-lg text-[12px]"
                  onClick={() => setView("gpl")}
                >
                  查看 GPL-3.0 全文
                </Button>
              </Block>

              <Block title="本移植版改了什么">
                <ul className="flex flex-col gap-1.5 text-[12px] leading-relaxed text-muted-foreground">
                  <Bullet>新增飞牛网关桥接层：把飞牛桌面转来的请求翻译成引擎的管理接口，并分发页面。</Bullet>
                  <Bullet>新增前端界面：替代上游的桌面窗口，只负责操作，不参与下载本身。</Bullet>
                  <Bullet>新增飞牛应用打包骨架：清单、启停脚本、图标、网关配置。</Bullet>
                  <Bullet>引擎本体沿用上游源码，下载逻辑未改；仅为静态链接补齐了少量缺失的系统函数符号。</Bullet>
                </ul>
              </Block>

              <Block title="其他开源组件">
                <div className="flex flex-col gap-1.5 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">
                      rqbit（BT 下载引擎片段）
                      <span className="ml-1 text-muted-foreground">Apache-2.0</span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 rounded-lg text-[12px]"
                      onClick={() => setView("apache")}
                    >
                      看全文
                    </Button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">
                      图标、字体、旗标、IP 归属地数据
                      <span className="ml-1 text-muted-foreground">多项许可</span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 rounded-lg text-[12px]"
                      onClick={() => setView("attribution")}
                    >
                      看清单
                    </Button>
                  </div>
                </div>
              </Block>

              <Block title="源码从哪拿">
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  上游源码在上面那个仓库里，任何人都能取。
                </p>
                <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
                  本移植版新增的三个部分（桥接层、前端界面、打包骨架）连同上游源码，
                  一起打成了
                  <span className="text-foreground">「对应源码」压缩包</span>
                  ，与本安装包放在同一处发布，文件名形如
                  <span className="font-mono text-[11px] text-foreground"> mdm-版本号-source.tar.gz</span>
                  ，可直接下载，不需要向任何人索取。
                </p>
                <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
                  包里的说明文件写明了怎么把这份源码编成可运行的程序，以及第三方依赖
                  的版本从哪取。
                </p>
              </Block>

              <p className="px-0.5 text-[11px] leading-relaxed text-muted-foreground">
                本软件按原样提供，不附带任何担保。下载什么内容由使用者自行负责。
              </p>
            </div>
          ) : loading ? (
            <div className="flex items-center gap-2 py-8 text-[12px] text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              正在读文件…
            </div>
          ) : error ? (
            <p className="py-8 text-[12px] leading-relaxed text-destructive">{error}</p>
          ) : (
            // 许可证里有长 URL，pre-wrap 不会在长词中间断行，必须加 break-words。
            <pre className="pr-3 pb-1 font-mono text-[11px] leading-[1.7] break-words whitespace-pre-wrap text-foreground/90">
              {text}
            </pre>
          )}
        </div>

        {/* 页脚用实色 bg-muted 盖掉基类的 bg-muted/50，矮窗口里半透明底会显成灰块。 */}
        <DialogFooter
          className={cn(
            "shrink-0 bg-muted",
            drawer && "rounded-b-none -mx-3 -mb-3 px-3 py-2.5"
          )}
        >
          {doc && !loading && !error && (
            <span className="mr-auto text-[11px] text-muted-foreground">
              {doc.file} · {Math.max(1, Math.round(text.length / 1024))} KB
            </span>
          )}
          <Button size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface OpenSourceCardProps {
  /** 外部传入的打开方式；不传则卡片自己开弹窗。 */
  onOpen?: () => void
}

/** 设置页「关于」里的开源卡片，弹窗状态自己管。 */
export function OpenSourceCard({ onOpen }: OpenSourceCardProps) {
  const [open, setOpen] = useState(false)
  const click = onOpen ?? (() => setOpen(true))

  return (
    <>
      <section className="rounded-lg border border-primary/25 bg-primary/5 p-3">
        <h3 className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
          <Info className="size-3.5 text-primary" />
          开源声明
          <span className="ml-auto shrink-0 rounded-md border bg-background/60 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
            v{SELF.version}
          </span>
        </h3>
        <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
          {SUMMARY}本应用是开源项目
          <span className="mx-1 text-foreground">Mister Download Manager</span>
          的飞牛移植版，按
          <span className="mx-1 text-foreground">GPL-3.0</span>
          授权，源码与安装包在三处仓库同步发布。
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" className="h-7 rounded-lg text-[12px]" onClick={click}>
            查看完整声明
          </Button>
          <a
            href={SELF.repos[0].href}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            本项目仓库
            <ExternalLink className="size-3" />
          </a>
          <a
            href={REPO}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            上游仓库
            <ExternalLink className="size-3" />
          </a>
          <a
            href={HOME}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            官网
            <ExternalLink className="size-3" />
          </a>
        </div>
      </section>

      {!onOpen && <OpenSourceDialog open={open} onOpenChange={setOpen} />}
    </>
  )
}

function Block({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: ReactNode
}) {
  return (
    <section className="rounded-lg border bg-muted/30 p-3">
      <h3 className="text-[12px] font-medium text-foreground">{title}</h3>
      {hint && (
        <p className="mt-1 mb-2 text-[11px] leading-relaxed text-muted-foreground">{hint}</p>
      )}
      <div className={hint ? "" : "mt-2"}>{children}</div>
    </section>
  )
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 gap-2">
      <span className="w-10 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-foreground/90" title={value}>
        {value}
      </span>
    </div>
  )
}

function LinkLine({ label, href, text }: { label: string; href: string; text: string }) {
  return (
    <div className="flex min-w-0 gap-2">
      <span className="w-10 shrink-0 text-muted-foreground">{label}</span>
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="min-w-0 flex-1 truncate text-foreground/90 underline-offset-2 hover:text-primary hover:underline"
        title={href}
      >
        {text}
      </a>
    </div>
  )
}

function Bullet({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-1.5">
      <span aria-hidden className="mt-[0.45em] size-1 shrink-0 rounded-full bg-muted-foreground/50" />
      <span className="min-w-0 flex-1">{children}</span>
    </li>
  )
}

/**
 * 一行一个仓库。左边放平台名、右边放仓库路径，路径超长时截断——
 * 弹窗只有 560 宽，GitCode 那条比 GitHub 长，不截断会把整行顶出去。
 */
function RepoRow({ host, href, path }: { host: string; href: string; path: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={`在 ${host} 打开本项目仓库`}
      title={href}
      className="flex min-w-0 items-center gap-2 rounded-md border bg-background/60 px-2 py-1 text-[12px] text-foreground/90 underline-offset-2 hover:border-primary/40 hover:text-primary hover:underline"
    >
      <span className="shrink-0">{host}</span>
      <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">{path}</span>
      <ExternalLink className="size-3 shrink-0 opacity-70" />
    </a>
  )
}
