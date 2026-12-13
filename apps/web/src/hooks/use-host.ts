// 宿主能力的 React 侧封装：探测状态与离开提示的挂载/卸载。降级由 lib/host.ts 保证。

import { useEffect, useState } from "react"
import { ensureHost, hostAvailable, setLeaveTips } from "@/lib/host"

/** 宿主在不在（探一次，缓存）。 */
export function useHostAvailable(): boolean {
  const [ok, setOk] = useState(hostAvailable())

  useEffect(() => {
    let gone = false
    void ensureHost().then((host) => {
      if (!gone) setOk(host !== null)
    })
    return () => {
      gone = true
    }
  }, [])

  return ok
}

/** 有未保存改动时开启「离开页面提示」，保存或卸载时清掉。 */
export function useLeaveTips(active: boolean): void {
  useEffect(() => {
    if (!active) return
    void setLeaveTips(true)
    return () => {
      void setLeaveTips(false)
    }
  }, [active])
}
