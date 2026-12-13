// 跳到飞牛里本应用的设置页（openAppSetting）。宿主不可用时按钮保留，点击给出说明。

import { useState } from "react"
import { ExternalLink } from "lucide-react"
import { openAppSettingPage } from "@/lib/host"
import { useHostAvailable } from "@/hooks/use-host"

export function AppSettingLink() {
  const hostReady = useHostAvailable()
  const [note, setNote] = useState<string | null>(null)

  async function go() {
    if (!hostReady) {
      setNote("当前不在飞牛窗口内，请在飞牛桌面打开本应用后再设置。")
      return
    }
    const result = await openAppSettingPage()
    if (!result.ok) {
      setNote("没能打开应用设置页，也可以在飞牛「应用中心」里进入本应用设置。")
    }
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => void go()}
        className="inline-flex items-center gap-1 text-[11px] text-primary underline-offset-2 hover:underline"
      >
        <ExternalLink className="size-3" />
        管理授权目录
      </button>
      {note && <p className="mt-1 text-[11px] text-muted-foreground">{note}</p>}
    </div>
  )
}
