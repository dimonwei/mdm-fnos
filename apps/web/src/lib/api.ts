// 与中间层（mdm-fnos-bridge）的约定：
//   POST <前缀>/api/cmd   请求体一条命令，应答 {"ok":true,"answer":<引擎原样应答>}；
//                         引擎没在跑时回 503 + code:"engine-down"。
//   其余接口各有专门用途，不是通用命令通道：/api/settings（读写设置）、/api/setup（首次初始化）、
//   /api/auth（登录）、/api/places（可选的位置）、/api/fs（列目录）、/api/fs/mkdir（新建文件夹）、
//   /api/tracker-list（测公共 tracker 地址）、/api/mcp（MCP 服务开关与令牌）。
//
// 这里以前写着一条「GET /api/list 等同 list 命令」，桥里从来没有这个路由，是注释先于实现的
// 遗留。维护时被它误导过一次（桥里 main.rs 那边也留了同样的教训），所以改掉，只写真实存在的。

/** 网关前缀（生产为 /app/cn-dimonvic-mdm）。开发时页面在根路径，前缀为空。 */
const BASE = (() => {
  const path = window.location.pathname.replace(/\/index\.html$/, "")
  return path.replace(/\/+$/, "")
})()

export class ApiError extends Error {
  code: string
  constructor(message: string, code = "failed") {
    super(message)
    this.name = "ApiError"
    this.code = code
  }
}

/** 桥没带 error 文案时的兜底：机器码要有一句能直接给用户看的话。 */
const CODE_TEXT: Record<string, string> = {
  "forbidden-user": "当前账号不是管理员，只有管理员能改设置或删除任务",
  "auth-required": "要先输入访问密码",
  "bad-password": "密码不对",
  "too-many-tries": "密码连错了几次，等一分钟再试",
  "no-password": "还没设置访问密码，去飞牛里的设置页设一个",
}

async function call<T>(path: string, init: RequestInit, ms: number): Promise<T> {
  const ctl = new AbortController()
  const timer = window.setTimeout(() => ctl.abort(), ms)
  try {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      signal: ctl.signal,
      credentials: "same-origin",
      cache: "no-store",
    })
    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      // 网关异常时会吐 HTML 错误页，这里统一当作"引擎失联"。
    }
    const wrap = payload as { ok?: boolean; answer?: T; error?: string; code?: string } | null
    if (!res.ok || !wrap || wrap.ok !== true) {
      const code = wrap?.code ?? "failed"
      const text = wrap?.error || CODE_TEXT[code] || `请求失败（HTTP ${res.status}）`
      throw new ApiError(text, code)
    }
    return wrap.answer as T
  } catch (e) {
    if (e instanceof ApiError) throw e
    if (e instanceof DOMException && e.name === "AbortError") {
      throw new ApiError("引擎没有响应", "timeout")
    }
    throw new ApiError("连不上后台服务", "network")
  } finally {
    window.clearTimeout(timer)
  }
}

function postJson<T>(path: string, body: unknown, ms: number): Promise<T> {
  return call<T>(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    ms
  )
}

function getJson<T>(path: string, ms: number): Promise<T> {
  return call<T>(path, { method: "GET" }, ms)
}

export type DownloadStatus = "Queued" | "Downloading" | "Stopped" | "Complete" | "Error"

export interface DownloadItem {
  id: number
  file: string
  url: string
  path: string
  status: DownloadStatus | string
  size: number | null
  downloaded: number
  speed: number
  added: string | null
  category: string
  error: string | null
  left: number | null
  exists: boolean | null
  finished: number | null
  kind: string | null
  redownload: boolean
  icon: string | null
}

export interface QueueInfo {
  name: string
  running: boolean
  ids: number[]
}

export interface CategoryInfo {
  key: string
  name: string
}

export interface ListAnswer {
  downloads: DownloadItem[]
  speed: number
  queues: QueueInfo[]
  categories: CategoryInfo[]
  free: number | null
}

/** 一条命令。字段名与引擎约定一致，未用到的留空。 */
export interface Command {
  url?: string
  dir?: string
  name?: string
  category?: string
  queue?: string
  later?: boolean
  silent?: boolean
  start_queue?: boolean
  action?: "pause" | "start" | "remove" | "delete" | "start_queue" | "stop_queue"
  ids?: number[]
  query?: "list" | "peers"
}

export interface ActAnswer {
  done: number[]
  skipped: { id: number; why: string }[]
}

export interface AddAnswer {
  id?: number
  pending: boolean
}

export interface ErrorAnswer {
  error: string
  code?: string
}

/** 发一条命令，拿引擎的原样应答。 */
export function command<T>(cmd: Command, ms = 8000): Promise<T> {
  return postJson<T>("/api/cmd", cmd, ms)
}

/** 取整份下载列表。超时比普通命令宽松一点，列表可能很大。 */
/** 列表应答。`unchanged` 为真时 `answer` 是空的——界面保持原样即可。 */
export interface ListPayload {
  answer: ListAnswer | null
  version: number
  unchanged: boolean
}

/**
 * 手上这一份列表的版本号。桥凭它判断「还要不要重发整包」。
 *
 * 各标签页各记各的，不共享。桥那边按版本号比对：谁落后谁拿全量，
 * 所以不会出现「别人刷新过、我这里永远停在旧数据」的情况。
 */
let listVersion = 0

/**
 * 取一次列表。
 *
 * 和其余命令不一样，这里不走通用的 `postJson`：要带版本号出去、
 * 要读版本号回来，还要能识别「什么都没变」的轻响应。这三个都不在
 * 通用封装的表达范围内。
 */
export async function fetchList(): Promise<ListPayload> {
  const ctl = new AbortController()
  const timer = window.setTimeout(() => ctl.abort(), 6000)
  try {
    const res = await fetch(`${BASE}/api/cmd`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // 我手上是哪一版。桥若正好是这一版，只回几十个字节。
        "x-mdm-list-version": String(listVersion),
      },
      body: JSON.stringify({ query: "list" }),
      signal: ctl.signal,
      credentials: "same-origin",
      cache: "no-store",
    })
    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      // 网关异常时会吐 HTML 错误页，这里统一当作"引擎失联"。
    }
    const wrap = payload as {
      ok?: boolean
      answer?: ListAnswer
      error?: string
      code?: string
      unchanged?: boolean
      version?: number
    } | null
    if (!res.ok || !wrap || wrap.ok !== true) {
      const code = wrap?.code ?? "failed"
      const text = wrap?.error || CODE_TEXT[code] || `请求失败（HTTP ${res.status}）`
      throw new ApiError(text, code)
    }

    const ver = Number(res.headers.get("x-mdm-list-version") ?? wrap.version ?? listVersion)
    if (Number.isFinite(ver) && ver > 0) listVersion = ver

    if (wrap.unchanged === true) {
      return { answer: null, version: listVersion, unchanged: true }
    }
    return { answer: wrap.answer as ListAnswer, version: listVersion, unchanged: false }
  } catch (e) {
    if (e instanceof ApiError) throw e
    if (e instanceof DOMException && e.name === "AbortError") {
      throw new ApiError("引擎没有响应", "timeout")
    }
    throw new ApiError("连不上后台服务", "network")
  } finally {
    window.clearTimeout(timer)
  }
}

/** 一个连接：对端地址、自称的客户端、收发字节数、协议。 */
export interface PeerRow {
  addr: string
  client?: string
  fetched: number
  uploaded: number
  kind?: string
}

export interface PeersAnswer {
  id: number
  peers: PeerRow[]
  trackers: string[]
  error?: string
}

/** 某个种子任务的连接详情。 */
export function fetchPeers(id: number): Promise<PeersAnswer> {
  return postJson<PeersAnswer>("/api/cmd", { query: "peers", ids: [id] }, 6000)
}

// ---------------------------------------------------------------- 设置

/** 页面能改的那几项（引擎设置里跟这台机器有关的部分）。 */
export interface EditableSettings {
  // 保存位置与常规
  one_folder?: boolean
  duplicate_action?: number
  user_agent?: string
  // 连接
  max_connections?: number
  many_connections?: boolean
  // 限速：单文件 + 合计
  speed_limit_on?: boolean
  speed_limit_kb?: number
  limiter_on_startup?: boolean
  global_limit_on?: boolean
  global_limit_kb?: number
  global_only_active?: boolean
  // 代理
  proxy_mode?: number
  proxy_kind?: string
  proxy_host?: string
  proxy_port?: string
  proxy_user?: string
  proxy_pass?: string
  proxy_http?: boolean
  proxy_https?: boolean
  proxy_ftp?: boolean
  proxy_remote_dns?: boolean
  // 种子：公共 tracker 列表（只给种子文件补 tracker，磁力解析不走这条路）
  torrent_public_trackers?: boolean
  /** 列表地址。空串 = 用内置默认地址（页面上的「恢复默认」就是把这一项清空）。 */
  torrent_public_trackers_url?: string
  // 远程管理（监听地址不由用户选，一律绑局域网全部地址）
  remote_on?: boolean
  remote_port?: number
  aria2_on?: boolean
  aria2_port?: number
  aria2_network?: boolean
  // 只读的"有没有设置过"标记
  proxy_pass_set?: boolean
  aria2_token_set?: boolean
  /** 访问密码是否已经设过。真正的哈希只留在服务端，这里只回真假。 */
  remote_pass_set?: boolean
  aria2_token?: string
}

export interface SettingsInfo {
  downloads_dir: string
  data_dir: string
  version: string
  pid: number | null
  setup_done: boolean
  editable: string[]
  /** 远程访问的实况：开没开、听没听上、地址是什么。 */
  remote?: RemoteState
/** 当前操作用户：`admin === false` 才是明确不是管理员，`null` 表示拿不到身份（桥一律放行）。 */
  user?: ViewerUser | null
}

/** 当前用户身份。三个字段都可能为 null。 */
export interface ViewerUser {
  id: string | null
  admin: boolean | null
  name: string | null
}

export interface RemoteState {
  on: boolean
  listening: boolean
  port: number
  /** 这个端口是否也认 https（自签证书）。 */
  tls?: boolean
  urls: string[]
  error?: string | null
}

export interface SettingsData {
  settings: EditableSettings
  info: SettingsInfo
}

export interface SaveResult {
  applied: Record<string, unknown>
  pid?: number
  restart?: boolean
  downloads_dir?: string | null
  note?: string
}

/** 读当前设置（含只读的路径与版本）。 */
export function fetchSettings(): Promise<SettingsData> {
  return getJson<SettingsData>("/api/settings", 6000)
}

// ---------------------------------------------------------------- 当前用户

/** 未取到身份时的占位值。 */
const UNKNOWN_VIEWER: ViewerUser = { id: null, admin: null, name: null }

let viewer: ViewerUser = UNKNOWN_VIEWER
let settled = false
let viewerPending: Promise<ViewerUser> | null = null

function normalizeViewer(raw: ViewerUser | null | undefined): ViewerUser {
  return {
    id: typeof raw?.id === "string" ? raw.id : null,
    admin: typeof raw?.admin === "boolean" ? raw.admin : null,
    name: typeof raw?.name === "string" ? raw.name : null,
  }
}

/** 同步读已取到的身份，首帧可用。 */
export function viewerNow(): ViewerUser {
  return viewer
}

/** 身份是否已经成功问过一遍（失败过仍是 false）。 */
export function viewerSettled(): boolean {
  return settled
}

/** 取一次身份：读 /api/settings 的 `info.user`，成功一次全页复用；失败不缓存，调用方可重试。 */
export function fetchViewer(): Promise<ViewerUser> {
  if (settled) return Promise.resolve(viewer)
  if (!viewerPending) {
    viewerPending = fetchSettings()
      .then((d) => {
        viewer = normalizeViewer(d.info.user)
        settled = true
        return viewer
      })
      .catch(() => viewer)
      .finally(() => {
        viewerPending = null
      })
  }
  return viewerPending
}

/**
 * 改设置。引擎重启后才采用新值，默认带 restart，通常一两秒。
 * `downloadsDir` 传了才改下载目录（它是引擎启动参数，不在 settings 里）。
 * `remotePass` 传了才改访问密码（桥自己的，不经过引擎，也不会触发重启）。
 */
export function saveSettings(
  patch: EditableSettings,
  downloadsDir?: string,
  restart = true,
  remotePass?: string
): Promise<SaveResult> {
  const body: Record<string, unknown> = { settings: patch, restart }
  if (downloadsDir !== undefined) body.downloads_dir = downloadsDir
  if (remotePass !== undefined) body.remote_pass = remotePass
  return postJson<SaveResult>("/api/settings", body, 60000)
}

// ---------------------------------------------------------------- 目录浏览

export interface FsDir {
  name: string
  path: string
}

export interface FsList {
  path: string
  parent: string | null
  writable: boolean
  dirs: FsDir[]
}

/** 一个"能用的位置"：现在存哪、应用共享目录、某个存储卷。 */
export interface Place {
  name: string
  path: string
  note: string
  writable: boolean
}

/** 可选位置。页面只在这几个位置里浏览，不摆出系统目录树。 */
export function fetchPlaces(): Promise<{ places: Place[] }> {
  return getJson<{ places: Place[] }>("/api/places", 6000)
}

/** 列子目录（限于本应用的可用位置）。 */
export function fetchDirs(path: string): Promise<FsList> {
  return getJson<FsList>(`/api/fs?path=${encodeURIComponent(path)}`, 8000)
}

/**
 * 只问"这个目录能不能往里下载"，不列子目录。
 *
 * 「选文件夹」落地的那一刻问一次：能写就直接收下；不能写会抛出 `dir-not-writable`，
 * 页面据此提示"要不要去授权"。判定和真正加任务时是桥里同一个函数，
 * 所以不会出现"选的时候说行、加任务的时候说不行"。
 */
export function checkDir(path: string): Promise<{ path: string; writable: boolean }> {
  return postJson<{ path: string; writable: boolean }>("/api/fs/check", { path }, 8000)
}

/** 在这个目录下新建一层文件夹。 */
export function makeDir(parent: string, name: string): Promise<{ path: string }> {
  return postJson<{ path: string }>("/api/fs/mkdir", { parent, name }, 8000)
}

// ---------------------------------------------------------------- 初始化

export interface SetupStatus {
  needed: boolean
  downloads_dir: string
  data_dir: string
  version: string
  suggestions: FsDir[]
}

export function fetchSetup(): Promise<SetupStatus> {
  return getJson<SetupStatus>("/api/setup", 6000)
}

/** 第一次打开时定下保存位置（可一并定线程数与限速）。 */
export function runSetup(downloadsDir: string, settings: EditableSettings): Promise<SaveResult> {
  return postJson<SaveResult>("/api/setup", { downloads_dir: downloadsDir, settings }, 60000)
}

// ---------------------------------------------------------------- 访问密码
// 只有远程端口（局域网里直接打开 IP:端口）才需要密码；走飞牛网关时飞牛已经登录过，
// 桥上判 trusted，不再问第二遍。所以远端页面先问一次 `/api/auth` 的状态。

export interface AuthState {
  /** 这个入口要不要密码。 */
  need: boolean
  /** 当前这张会话票算不算有效。 */
  authed: boolean
  /** 试错太多被暂时锁住。 */
  locked: boolean
}

export function fetchAuth(): Promise<AuthState> {
  return getJson<AuthState>("/api/auth", 6000)
}

/** 登录。口令校验在桥上做 PBKDF2，慢一点，超时放宽。 */
export function login(password: string): Promise<{ authed: boolean }> {
  return postJson<{ authed: boolean }>("/api/auth", { password }, 15000)
}

export function logout(): Promise<{ authed: boolean }> {
  return postJson<{ authed: boolean }>("/api/auth", { logout: true }, 6000)
}

// ---------------------------------------------------------------- AI 接入（MCP）
// 桥自己就是 MCP 服务端，AI 客户端直接连 `<地址>/mcp`。
// 网页密码给人输（Cookie），这里的令牌给程序带（Bearer），两者互不影响。

export interface McpStatus {
  /** 有没有发过令牌。没发过的话 /mcp 一律拒绝。 */
  enabled: boolean
  /** 令牌前 8 位，用来确认"是哪一张"。完整令牌只在生成时回一次。 */
  hint: string | null
  /** 固定是 /mcp。 */
  path: string
  /** 远程端口，拼地址用。 */
  remote_port: number
}

export function fetchMcp(): Promise<McpStatus> {
  return getJson<McpStatus>("/api/mcp", 6000)
}

/** 生成新令牌。明文只在这一刻回来，页面要立刻让人复制走。 */
export function createMcpToken(): Promise<{ enabled: boolean; token: string }> {
  return postJson<{ enabled: boolean; token: string }>("/api/mcp", { regenerate: true }, 15000)
}

export function revokeMcpToken(): Promise<{ enabled: boolean }> {
  return postJson<{ enabled: boolean }>("/api/mcp", { revoke: true }, 15000)
}

// ---------------------------------------------------------------- 公共 tracker 列表

/** 引擎上次取到的列表（它自己写在 torrents/public-trackers.json 里）。 */
export interface TrackerCache {
  has: boolean
  /** 从哪个地址取的。 */
  source?: string
  /** 上次开始取的时间（Unix 秒，0 = 从没取过）。 */
  tried?: number
  /** 上次取成功的时间（Unix 秒，0 = 从没取成过）。 */
  fetched?: number
  count?: number
  /** 前三条，用来让人一眼看出这是不是真的列表。 */
  sample?: string[]
}

export interface TrackerListInfo {
  /** 开关开着没有。 */
  enabled: boolean
  /** 现在真正生效的地址（自己填过就是自己填的）。 */
  url: string
  /** 内置的默认地址。 */
  default: string
  /** 是不是自己填过地址。 */
  custom: boolean
  cache: TrackerCache
}

export function fetchTrackerList(): Promise<TrackerListInfo> {
  return getJson<TrackerListInfo>("/api/tracker-list", 6000)
}

/** 拿一个地址在这台 NAS 上真去取一次。慢，所以要给足时间。 */
export function testTrackerList(url: string): Promise<{
  url: string
  count: number
  sample: string[]
}> {
  return postJson("/api/tracker-list", { url }, 25000)
}
