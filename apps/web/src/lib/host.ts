// 飞牛宿主能力的统一入口。宿主不存在或调用失败时一律静默，由调用方按返回值决定是否提示。

import { TrimApp } from "@trimjs/web-app"

/** 宿主主题：飞牛桌面当前是深色还是浅色。 */
export type HostTheme = "dark" | "light"

/** 宿主操作结果。 */
export interface HostResult {
  ok: boolean
  reason?: string
}

/** 宿主调用结果。 */
type HostCall<T> = { ok: true; value: T } | { ok: false; reason: string }

/** ready() 上限：普通浏览器里它可能一直不返回。 */
const READY_TIMEOUT_MS = 1500

let sdk: TrimApp | null = null
let probe: Promise<TrimApp | null> | null = null
let available = false
let why: string | null = null
// `$on('os/theme')` 全页面只订阅一次，回调换成最新的那个。
let themeWired = false
let themeSink: ((theme: HostTheme) => void) | null = null

/** 只写日志，不弹错。 */
function note(what: string, detail?: unknown): void {
  if (detail === undefined) console.info(`[宿主] ${what}`)
  else console.info(`[宿主] ${what}`, detail)
}

async function detect(): Promise<TrimApp | null> {
  try {
    const instance = new TrimApp()
    const alive = await Promise.race([
      instance.ready().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), READY_TIMEOUT_MS)),
    ])
    if (!alive) {
      sdk = null
      available = false
      why = "这个页面不是在飞牛窗口里打开的"
      return null
    }
    sdk = instance
    // isStandaloneWeb 为 true 时没有宿主能力（远程地址在普通浏览器里打开）。
    available = instance.isStandaloneWeb === false
    why = available ? null : "飞牛宿主那边说这里用不了系统功能"
    return available ? instance : null
  } catch (e) {
    sdk = null
    available = false
    why = e instanceof Error ? `连不上飞牛宿主：${e.message}` : "连不上飞牛宿主"
    note("初始化失败", e)
    return null
  }
}

/** 探一次宿主，结果缓存。 */
export function ensureHost(): Promise<TrimApp | null> {
  if (!probe) probe = detect()
  return probe
}

/** 同步读探测结果；还没探完就是 false。 */
export function hostAvailable(): boolean {
  return available
}

/** 宿主不可用的原因。 */
export function hostReason(): string | null {
  return why
}

/** 主题订阅只在 Web 宿主里可用（`$on` 的限制），且必须探完才知道。 */
export function hostEventsSupported(): boolean {
  return sdk !== null && sdk.isWeb === true && sdk.isStandaloneWeb === false
}

/** 调一次宿主方法：没宿主或有异常都收成 {ok:false}，不往外抛。 */
async function withHost<T>(what: string, fn: (host: TrimApp) => Promise<T>): Promise<HostCall<T>> {
  const host = await ensureHost()
  if (!host) return { ok: false, reason: why ?? "这里用不了飞牛的系统功能" }
  try {
    return { ok: true, value: await fn(host) }
  } catch (e) {
    note(`${what}出错`, e)
    return { ok: false, reason: `${what}没成功，稍后再试一次` }
  }
}

/** 宿主应答里带了非 0 编号就是失败（`code === 0` 才算成功）。 */
function codeFailure(value: unknown): string | null {
  if (!value || typeof value !== "object") return null
  const answer = value as { code?: unknown; msg?: unknown }
  if (typeof answer.code !== "number" || answer.code === 0) return null
  const msg = typeof answer.msg === "string" ? answer.msg.trim() : ""
  return msg ? `飞牛回了编号 ${answer.code}：${msg}` : `飞牛回了编号 ${answer.code}`
}

/** 读一次宿主主题；宿主不在或读不到都返回 null（页面继续用浏览器/系统的配色）。 */
export async function hostTheme(): Promise<HostTheme | null> {
  if (!(await ensureHost())) return null
  const call = await withHost("读取平台配置", (host) => host.getPlatformConfig())
  if (!call.ok || !call.value) return null
  const theme = call.value.theme
  return theme === "dark" || theme === "light" ? theme : null
}

/** 订阅宿主主题变化；不支持 `$on` 的宿主返回 false，页面按系统配色显示。 */
export async function watchHostTheme(sink: (theme: HostTheme) => void): Promise<boolean> {
  themeSink = sink
  await ensureHost()
  if (!hostEventsSupported()) return false
  if (themeWired) return true
  const host = sdk
  if (!host) return false
  try {
    await host.$on("os/theme", (theme: unknown) => {
      if (theme !== "dark" && theme !== "light") return
      themeSink?.(theme)
    })
    themeWired = true
    return true
  } catch (e) {
    note("订阅主题变化失败", e)
    return false
  }
}

/** 改窗口标题；宿主不在就静默返回。 */
export async function setWindowTitle(title: string): Promise<void> {
  const clean = title.trim()
  if (!clean) return
  const host = await ensureHost()
  if (!host) return
  try {
    await host.setTitle(clean)
  } catch (e) {
    note("设置窗口标题失败", e)
  }
}

/** 打开飞牛的文件管理器并定位到指定路径。 */
export async function openInFileManager(path: string): Promise<HostResult> {
  const target = path.trim()
  if (!target) return { ok: false, reason: "这条任务还没有保存路径" }
  const call = await withHost("打开所在文件夹", (host) => host.openFileManager(target))
  if (!call.ok) return { ok: false, reason: call.reason }
  const bad = codeFailure(call.value)
  return bad ? { ok: false, reason: bad } : { ok: true }
}

/** 打开飞牛的文件详情页（元数据、权限）。 */
export async function showInFileDetails(path: string): Promise<HostResult> {
  const target = path.trim()
  if (!target) return { ok: false, reason: "这条任务还没有保存路径" }
  const call = await withHost("查看文件详情", (host) => host.showFileDetails([target]))
  if (!call.ok) return { ok: false, reason: call.reason }
  const bad = codeFailure(call.value)
  return bad ? { ok: false, reason: bad } : { ok: true }
}

/** 打开本应用在飞牛里的设置页（管理授权目录）。 */
export async function openAppSettingPage(): Promise<HostResult> {
  const call = await withHost("打开应用设置页", (host) => host.openAppSetting())
  if (!call.ok) return { ok: false, reason: call.reason }
  const bad = codeFailure(call.value)
  return bad ? { ok: false, reason: bad } : { ok: true }
}

/** 设置/清除「离开页面提示」：`on = false` 时调用不带参数的 setExitPageTips()。 */
export async function setLeaveTips(on: boolean): Promise<void> {
  const host = await ensureHost()
  if (!host) return
  try {
    if (on) {
      await host.setExitPageTips({
        title: "先别走？",
        content: "设置还没保存，离开这个页面后改动会丢失。",
      })
    } else {
      await host.setExitPageTips()
    }
  } catch (e) {
    note("离开提示没设置上", e)
  }
}
