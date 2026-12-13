import { useEffect, useState } from "react"
import { TOUCH_QUERY } from "@/lib/view"

/**
 * 主输入设备是不是手指（触屏）。
 *
 * 与 useNarrow 分开：宽度管「放得下几列」，这个管「点得中多大」。
 * 平板竖屏 768 像素宽，放得下桌面骨架，但手指点 28 像素的行就是点不中——
 * 以前只按宽度判断，于是平板这一档一直是 28，正好漏在这里。
 *
 * 首帧取真实值，避免先按鼠标档渲染一帧再跳高，看得见地抖一下。
 */
export function useTouch(): boolean {
  const [touch, setTouch] = useState(
    () => typeof window !== "undefined" && window.matchMedia(TOUCH_QUERY).matches
  )

  useEffect(() => {
    const mq = window.matchMedia(TOUCH_QUERY)
    const apply = () => setTouch(mq.matches)
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [])

  return touch
}
