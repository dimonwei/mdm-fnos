import { useEffect, useRef, useState } from "react"
import { Lock } from "lucide-react"
import { ApiError, login } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface LoginGateProps {
  /** 登录成功：上层据此换成正式界面。 */
  onDone: () => void
}

/**
 * 远程端口的密码框。只有"局域网里直接打开 IP:端口"才会走到这里——
 * 走飞牛网关时飞牛已经登录过，桥上不再问第二遍。
 */
export function LoginGate({ onDone }: LoginGateProps) {
  const [pass, setPass] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // 一进来就把光标放进密码框：这是这台设备上唯一要做的事。
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const submit = async () => {
    if (busy) return
    const value = pass.trim()
    if (!value) {
      setError("先输入密码")
      return
    }
    setBusy(true)
    setError(null)
    try {
      await login(value)
      onDone()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "登录失败，再试一次")
      // 密码清掉但保留焦点，方便直接重输。
      setPass("")
      inputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="app-canvas flex h-full items-center justify-center p-6">
      <div className="panel w-full max-w-sm p-6">
        <div className="mb-1 flex items-center gap-2">
          <Lock className="size-4 text-muted-foreground" />
          <h1 className="text-[15px] font-medium">需要访问密码</h1>
        </div>
        <p className="mb-5 text-[13px] leading-relaxed text-muted-foreground">
          这是从局域网直接打开的页面。输一次密码，这台设备就记住了。
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <input
            ref={inputRef}
            type="password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            placeholder="访问密码"
            autoComplete="current-password"
            aria-label="访问密码"
            className={cn(
              "h-9 w-full rounded-md border border-input bg-background px-3 text-[13px] outline-none",
              "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
            )}
          />
          <Button type="submit" className="mt-3 h-9 w-full" disabled={busy}>
            {busy ? "正在验证…" : "进入"}
          </Button>
        </form>

        {error && (
          <p className="mt-3 text-[12.5px] text-destructive" role="alert">
            {error}
          </p>
        )}

        <p className="mt-4 text-[11.5px] leading-relaxed text-muted-foreground/80">
          忘了密码：在飞牛的窗口里打开「设置 → 远程管理」重设一个。
        </p>
      </div>
    </div>
  )
}
