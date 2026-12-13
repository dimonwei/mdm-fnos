import { useEffect, useState } from "react"
import { NARROW_QUERY } from "@/lib/view"

/**
 * 当前是不是窄屏（手机竖屏那种宽度）。
 *
 * 判断口径统一走 lib/view 里的 NARROW_QUERY，和 Tailwind 的 md 断点互补，
 * 免得这里用 767、那里用 768，出现"样式已经是手机版、逻辑还以为自己是桌面"的错位。
 *
 * 首帧就取真实值：如果用 useState(false) 再在 effect 里改，窄屏上会先按桌面渲染
 * 一帧再跳成手机版，看得见的闪一下。
 */
export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia(NARROW_QUERY).matches
  )

  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY)
    const apply = () => setNarrow(mq.matches)
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [])

  return narrow
}
