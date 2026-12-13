// 数值格式化：一律中文单位，1024 进制（与文件管理器一致）。

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"]

/** 字节数；未知（null）时给中文占位。 */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—"
  if (n < 1024) return `${n} B`
  let v = n
  let i = 0
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024
    i++
  }
  const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
  return `${v.toFixed(digits)} ${UNITS[i]}`
}

/** 速度；0 显示为空白，列表才干净。 */
export function speed(n: number | undefined | null): string {
  if (!n) return ""
  return `${bytes(n)}/秒`
}

/** 剩余时间，按当前速度估算。 */
export function eta(left: number | null, spd: number): string {
  if (left === null || left <= 0) return ""
  if (spd <= 0) return "—"
  const secs = Math.round(left / spd)
  if (secs < 1) return ""
  if (secs < 60) return `${secs} 秒`
  if (secs < 3600) return `${Math.round(secs / 60)} 分钟`
  if (secs < 86400) {
    const h = Math.floor(secs / 3600)
    const m = Math.round((secs % 3600) / 60)
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`
  }
  const d = Math.floor(secs / 86400)
  const h = Math.round((secs % 86400) / 3600)
  return h ? `${d} 天 ${h} 小时` : `${d} 天`
}

/** 百分比（0–100）；总量未知时给 null。 */
export function percent(done: number, total: number | null): number | null {
  if (!total || total <= 0) return null
  return Math.max(0, Math.min(100, (done / total) * 100))
}

/** 状态的中文名与配色用途。 */
export const STATUS_LABEL: Record<string, string> = {
  Queued: "排队中",
  Downloading: "下载中",
  Stopped: "已停止",
  Complete: "已完成",
  Error: "出错",
  // 磁力链接要先取种子，期间不算「下载中」。
  Lookup: "解析种子里",
  LookupFailed: "解析失败",
}

/** 分类的中文名：引擎给的是英文键。 */
const CATEGORY_LABEL: Record<string, string> = {
  general: "常规",
  compressed: "压缩包",
  documents: "文档",
  music: "音乐",
  programs: "程序",
  video: "视频",
  torrents: "种子",
}

export function categoryLabel(key: string, name?: string): string {
  if (name && name !== key) return name
  return CATEGORY_LABEL[key.toLowerCase()] ?? name ?? key
}

/** 英文月份缩写：引擎的时间是 C 风格（`Dec 08 23:52:27 2026`），不是 ISO。 */
const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

function pad2(v: string | number): string {
  return String(v).padStart(2, "0")
}

/** 引擎给的时间统一成「2026年12月08日 23:52:27」。
 *
 *  以前这里只认 `2026-12-08` 这种 ISO 写法，认不出就硬截 16 个字——引擎实际给的是
 *  `Dec 08 23:52:27 2026`，于是右键菜单上显示成半截英文，年份还丢了。
 *  现在按三种常见写法解析；真认不出来就原样返回，宁可难看也不截断。 */
export function fullTime(text: string | null | undefined): string {
  const s = (text ?? "").trim()
  if (!s) return ""

  // 2026-12-08 23:52:27 / 2026-12-08T23:52:27
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (m) {
    return `${m[1]}年${pad2(m[2])}月${pad2(m[3])}日 ${pad2(m[4])}:${m[5]}:${m[6] ?? "00"}`
  }

  // Dec 08 23:52:27 2026（引擎现在的写法）
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})/)
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()]
    if (month) {
      return `${m[6]}年${pad2(month)}月${pad2(m[2])}日 ${pad2(m[3])}:${m[4]}:${m[5]}`
    }
  }

  // 2026年12月08日 23:52:27
  m = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (m) {
    return `${m[1]}年${pad2(m[2])}月${pad2(m[3])}日 ${pad2(m[4])}:${m[5]}:${m[6] ?? "00"}`
  }

  return s
}

/** 完成时间引擎给的是 Unix 秒，换成和上面一致的写法。 */
export function fullTimeFromUnix(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return ""
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return ""
  return (
    `${d.getFullYear()}年${pad2(d.getMonth() + 1)}月${pad2(d.getDate())}日 ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  )
}

/** 列表里地方小，只留「12月08日 23:52」。 */
export function shortDate(text: string | null): string {
  const full = fullTime(text)
  const m = full.match(/^\d{4}年(\d{2})月(\d{2})日 (\d{2}:\d{2})/)
  return m ? `${m[1]}月${m[2]}日 ${m[3]}` : full
}
