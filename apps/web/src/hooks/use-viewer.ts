// 当前账号是不是管理员：`admin === false` 才进只读态，`null`（拿不到身份）按可操作处理。
// 身份问一次后全页复用；问不到就按未知处理，界面照常可用。

import { useEffect, useState } from "react"
import { fetchViewer, viewerNow, viewerSettled, type ViewerUser } from "@/lib/api"

export interface Viewer {
  user: ViewerUser
  /** 明确不是管理员：删除与保存设置禁用。 */
  readOnly: boolean
}

/** 重试次数与间隔：桥重启通常一两秒。 */
const RETRIES = 3
const RETRY_MS = 2500

export function useViewer(): Viewer {
  const [user, setUser] = useState<ViewerUser>(viewerNow())

  useEffect(() => {
    let gone = false
    let timer: number | null = null
    let tries = 0

    const pull = async () => {
      tries += 1
      const next = await fetchViewer()
      if (gone) return
      setUser(next)
      // 只在没问成时重试。
      if (!viewerSettled() && tries < RETRIES) {
        timer = window.setTimeout(() => void pull(), RETRY_MS)
      }
    }

    void pull()
    return () => {
      gone = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  return { user, readOnly: user.admin === false }
}
