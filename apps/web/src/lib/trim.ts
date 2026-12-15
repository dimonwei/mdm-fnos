// 飞牛宿主自带的目录选择器：选中的目录会被当场授权给本应用。
// 失败按错误编号分流，文案只作兜底——官方文案里没有「鉴权」这类关键字，匹配会漏。

import { ensureHost, hostReason } from "@/lib/host"

/** 平台错误编号 → 用户可读说明。编号稳定，文案会变。 */
const CODE_HINTS: Record<number, string> = {
  1000000: "飞牛内部出错了，稍等一下再试",
  1000001: "飞牛那边说登录状态不对，重新登录一次再试",
  1000002: "这个能力没被授权：确认应用是覆盖安装的（权限声明只在安装时生效）",
  1000030: "这个位置不能用，换一个目录",
  1000300: "飞牛没找到这个应用，到应用中心确认它是「运行中」",
  1000701: "这个目录已经不在了，重新选一个",
  1003103: "应用权限没生效，卸载重装一次再试",
  1003201: "管理员关掉了普通用户的选择目录功能，找管理员开一下",
}

/** 认不出的失败：说事实 + 一个可执行动作。 */
function unknownFailure(code: number | undefined, msg: string): string {
  const fact = msg
    ? `飞牛那边没把目录传回来（提示「${msg}」）`
    : code === undefined
      ? "飞牛那边没把目录传回来"
      : `飞牛那边没把目录传回来（编号 ${code}）`
  return `${fact}，再试一次；一直这样就把应用重启一下`
}

/** 原生选择器需要系统 1.2.0401 以上。 */
const NOT_SUPPORTED_TEXT =
  "这个版本的飞牛还没有原生目录选择器，升级到 1.2.0401 以上再选，或先到飞牛里配好保存位置。"

/** 宿主应答的最小形状。 */
interface BridgeAnswer {
  code?: number
  msg?: string
  error?: string
}

function asAnswer(value: unknown): BridgeAnswer {
  return value && typeof value === "object" ? (value as BridgeAnswer) : {}
}

/** 深挖应答里的第一个绝对路径：字符串、数组、嵌套对象都认。 */
function digPath(value: unknown, depth = 0): string | null {
  if (depth > 5 || value === null || value === undefined) return null
  if (typeof value === "string") {
    const s = value.trim()
    return s.startsWith("/") ? s : null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = digPath(item, depth + 1)
      if (hit) return hit
    }
    return null
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    for (const key of ["data", "path", "paths", "files", "file", "selected", "result", "list"]) {
      if (key in obj) {
        const hit = digPath(obj[key], depth + 1)
        if (hit) return hit
      }
    }
    // 约定的键都没有时，逐值再看一层。
    for (const v of Object.values(obj)) {
      if (typeof v === "string" || Array.isArray(v) || (v && typeof v === "object")) {
        const hit = digPath(v, depth + 1)
        if (hit) return hit
      }
    }
  }
  return null
}

export interface PickResult {
  /** 挑到的目录；取消或宿主不支持时为空。 */
  path?: string
  /** 出错说明。 */
  error?: string
  /**
   * 这次失败该不该给一个「去授权」的入口。
   *
   * 只有真和授权有关才置真：宿主不在（普通浏览器里打开）、能力没被授权、
   * 权限没生效、管理员关掉了普通用户的目录选择。取消、连接断了、内部出错都不置，
   * 那些情况给「去授权」只会把人领到没用的地方。
   */
  needsAuth?: boolean
}

/** 弹原生选择器挑一个目录；取消返回空对象，出错带上原因。 */
export async function pickNativeDirResult(title = "选择下载保存位置"): Promise<PickResult> {
  const host = await ensureHost()
  if (!host) {
    // 宿主不在就没有原生选择器。普通浏览器里打开时这是常态，不算故障；
    // 但"要授权"这件事确实成立，所以给一个去授权/去飞牛里打开的入口。
    return {
      error: `${hostReason() ?? "这里用不了飞牛的文件管理器"}，请在飞牛桌面的窗口里改保存位置`,
      needsAuth: true,
    }
  }
  try {
    const res = await host.pickUserFile({
      directory: true,
      title,
      okText: "用这个目录",
      sidebarGroup: ["myFiles", "otherShare", "favorites"],
    })
    // 宿主回 undefined 即用户取消（文档返回类型含 undefined）。
    if (!res) return {}
    const path = digPath(res)
    if (path) return { path }

    const answer = asAnswer(res)
    const msg = (answer.msg ?? "").trim()
    // 宿主也可能只给英文错误枚举（NOT_SUPPORTED 之类）。
    const kind = (answer.error ?? "").trim().toUpperCase()
    if (answer.code === 0) return {}
    if (/cancel|abort|取消|放弃/.test(msg.toLowerCase())) return {}
    // 关掉选择器时回 code:1 +「Operation failed」，属于取消而非失败。
    if (/^operation\s*fail(ed)?$/i.test(msg)) return {}
    if (/仅管理员|管理员已关闭/.test(msg)) return { error: CODE_HINTS[1003201], needsAuth: true }
    if (kind === "NOT_SUPPORTED") return { error: NOT_SUPPORTED_TEXT }
    if (kind === "SESSION_UNAVAILABLE") return { error: CODE_HINTS[1000001] }
    if (kind === "FORBIDDEN") return { error: CODE_HINTS[1000002], needsAuth: true }
    if (kind === "CONNECTION_CLOSED") {
      return { error: "和飞牛的连接断开了，刷新一下页面再试" }
    }

    // 先按编号给话；编号认不出或缺失都算失败。
    const code = typeof answer.code === "number" ? answer.code : undefined
    const hint = code === undefined ? undefined : CODE_HINTS[code]
    // 这两个编号说的都是"授权没到位"，给「去授权」才有用。
    const needsAuth = code === 1000002 || code === 1003103
    return { error: hint ?? unknownFailure(code, msg), needsAuth }
  } catch (e) {
    return {
      error: e instanceof Error ? `选择器出错：${e.message}，再试一次` : "选择器出错，再试一次",
    }
  }
}

/** 只用路径的简化版。 */
export async function pickNativeDir(title = "选择下载保存位置"): Promise<string | null> {
  const r = await pickNativeDirResult(title)
  return r.path ?? null
}
