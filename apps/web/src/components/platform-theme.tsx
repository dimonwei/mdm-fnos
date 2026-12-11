// 跟随飞牛桌面深浅色：getPlatformConfig 读一次，之后只有 Web 宿主订阅 $on('os/theme')。
// 独立浏览器与手机 App 内嵌页跟随浏览器/系统配色（next-themes 的 system）。

import { useEffect } from "react"
import { useTheme } from "next-themes"
import { hostTheme, watchHostTheme, type HostTheme } from "@/lib/host"

/** 把宿主主题落到 next-themes，不渲染任何东西。 */
export function PlatformTheme(): null {
  const { setTheme } = useTheme()

  useEffect(() => {
    let gone = false
    const apply = (theme: HostTheme) => {
      if (!gone) setTheme(theme)
    }
    // 宿主不在时为 null，不改变任何设置。
    void hostTheme().then((theme) => {
      if (theme) apply(theme)
    })
    // 订阅后续变化，host.ts 内部已按宿主能力过滤。
    void watchHostTheme(apply)
    return () => {
      gone = true
    }
  }, [setTheme])

  return null
}
