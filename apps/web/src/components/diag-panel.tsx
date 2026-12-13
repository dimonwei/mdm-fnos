// 界面诊断面板：地址栏带上 ?diag=1 才出现。
//
// 为什么要有这么一块：平板上的"样式不对"从截图里看不出原因——同样是"字挤在一起"，
// 可能是视口宽度不对、可能是像素比不对、可能是触屏判据没成立（于是没有操作按钮），
// 也可能是这台设备的 WebView 太旧，连颜色函数都不认（oklch/color-mix 全废，
// 布局却没坏）。这几种的表象完全不同、修法也完全不同，只能靠现场的真实数字分流。
//
// 硬编码颜色是故意的：这个面板的用途之一就是"主题变量坏掉时也能读"。
// 如果这台设备不支持 oklch，页面上其它东西都会失去颜色，这块必须还能看清。

import { useEffect, useMemo, useState } from "react"

/** 读一份现场快照。所有读取都兜住异常：诊断工具自己不能先崩。 */
function snapshot(): { group: string; rows: [string, string][] }[] {
  const out: { group: string; rows: [string, string][] }[] = []
  const safe = (fn: () => string, fallback = "取不到"): string => {
    try {
      return fn()
    } catch {
      return fallback
    }
  }
  const mq = (q: string): string => safe(() => String(window.matchMedia(q).matches))
  const css = (prop: string, value: string): string =>
    safe(() => String(CSS.supports(prop, value)))
  // 量 env()：建一个不可见探针把值当宽度写进去，读回计算值就是像素数。
  // 认不出这个关键字时宽度会退回 auto，读回来是空串，正好区分「0 像素」和「压根不认」。
  const probe = (expr: string): string => {
    const el = document.createElement("div")
    el.style.cssText = `position:absolute;left:-9999px;top:0;height:0;width:${expr}`
    document.body.appendChild(el)
    const w = getComputedStyle(el).width
    el.remove()
    return w || "（不认识这个值）"
  }

  out.push({
    group: "屏幕与视口",
    rows: [
      ["屏幕", safe(() => `${screen.width}×${screen.height}（可用高 ${screen.availHeight}）`)],
      ["视口", safe(() => `${window.innerWidth}×${window.innerHeight}`)],
      ["文档可视区", safe(() => `${document.documentElement.clientWidth}×${document.documentElement.clientHeight}`)],
      [
        "视觉视口",
        safe(() => {
          const v = window.visualViewport
          return v ? `${Math.round(v.width)}×${Math.round(v.height)}，缩放 ${v.scale.toFixed(2)}` : "不支持"
        }),
      ],
      ["像素比", safe(() => String(window.devicePixelRatio))],
      ["文档总宽", safe(() => `${document.documentElement.scrollWidth}（横向溢出 ${document.documentElement.scrollWidth - document.documentElement.clientWidth}px）`)],
      ["方向", safe(() => `${screen.orientation?.type ?? "未知"}${mq("(orientation: portrait)") === "true" ? "（媒体查询：竖）" : "（媒体查询：横）"}`)],
    ],
  })

  out.push({
    group: "触屏判据（决定有没有行内操作按钮）",
    rows: [
      ["pointer: coarse", mq("(pointer: coarse)")],
      ["pointer: fine", mq("(pointer: fine)")],
      ["any-pointer: coarse", mq("(any-pointer: coarse)")],
      ["any-pointer: fine", mq("(any-pointer: fine)")],
      ["hover: hover", mq("(hover: hover)")],
      ["触摸点数", safe(() => String(navigator.maxTouchPoints))],
    ],
  })

  // 安全区单列一组：安卓网页视图的 env(safe-area-inset-*) 只反映刘海/挖孔，
  // 不反映状态栏高度，这正是「手机上没事、平板上被状态栏压住」的原因。
  out.push({
    group: "安全区（安卓上只反映刘海，不反映状态栏）",
    rows: [
      ["env(safe-area-inset-top)", safe(() => probe("env(safe-area-inset-top)"))],
      ["env(safe-area-inset-bottom)", safe(() => probe("env(safe-area-inset-bottom)"))],
      ["env(safe-area-inset-left)", safe(() => probe("env(safe-area-inset-left)"))],
      ["env(safe-area-inset-right)", safe(() => probe("env(safe-area-inset-right)"))],
      ["外壳实际顶部留白", safe(() => {
        const el = document.querySelector(".app-canvas")
        return el ? getComputedStyle(el).paddingTop : "没找到外壳"
      })],
    ],
  })

  out.push({
    group: "断点（列数怎么分档）",
    rows: [
      ["≥768（五列）", mq("(min-width: 768px)")],
      ["≥1000（七列）", mq("(min-width: 1000px)")],
      ["宽度落在", window.innerWidth < 768 ? "四列档（<768）" : window.innerWidth < 1000 ? "五列档（768–999）" : "七列档（≥1000）"],
    ],
  })

  out.push({
    group: "样式能力（不支持的会整片失色/失效）",
    rows: [
      ["oklch() 颜色", css("color", "oklch(50% 0.1 200)")],
      ["color-mix()", css("color", "color-mix(in oklch, red 22%, transparent)")],
      ["svh 单位", css("height", "100svh")],
      ["dvh 单位", css("height", "100dvh")],
      [":has() 选择器", css("selector(:has(a))", "true")],
      ["@container", css("container-type", "inline-size")],
    ],
  })

  out.push({
    group: "页面实测",
    rows: [
      [
        "列表骨架列宽",
        safe(() => {
          const el = document.querySelector(".list-cols")
          if (!el) return "这一页没有列表"
          return getComputedStyle(el).gridTemplateColumns
        }),
      ],
      [
        "表头各格宽度",
        safe(() => {
          const head = document.querySelector('[role="row"]')
          if (!head) return "这一页没有表头"
          return Array.from(head.children)
            .map((c) => Math.round(c.getBoundingClientRect().width))
            .join(" / ")
        }),
      ],
      [
        "第一行高度",
        safe(() => {
          const row = document.querySelector('[role="row"]')
          return row ? `${Math.round(row.getBoundingClientRect().height)}px` : "这一页没有列表"
        }),
      ],
      [
        "有没有行内操作按钮",
        safe(() => {
          const b = document.querySelector('[data-col="action"]')
          if (!b) return "没有这一格（桌面骨架）"
          const s = getComputedStyle(b)
          return `${s.display === "none" ? "有但隐藏" : "显示"}，命中层高 ${safe(() => getComputedStyle(b.querySelector("button") ?? b, "::after").height)}`
        }),
      ],
      [
        "正文实测字号",
        safe(() => getComputedStyle(document.body).fontSize),
      ],
      [
        "文字自动放大",
        safe(() => {
          const s = getComputedStyle(document.body)
          const v = s.getPropertyValue("-webkit-text-size-adjust") || s.getPropertyValue("text-size-adjust")
          return v.trim() === "" ? "未设置（部分安卓浏览器会自己放大字号）" : v.trim()
        }),
      ],
    ],
  })

  out.push({
    group: "运行环境",
    rows: [
      ["浏览器标识", safe(() => navigator.userAgent)],
      ["页面地址", safe(() => window.location.pathname)],
      ["是否在飞牛宿主里", safe(() => (window.parent !== window ? "在内嵌框架里" : "独立页面"))],
      // 顶部留白是按这个判定走的：认成宿主就交给宿主让位、页面顶部归零。
      // 这里必须能看见判定结果——手机上「上面空一大截」就是这条判反了。
      [
        "宿主识别（决定顶部留白）",
        safe(() =>
          document.documentElement.classList.contains("fn-host")
            ? "已认成飞牛宿主：顶部交给宿主，页面不再留白"
            : "未认出（UA 里没有 FNAppVer/）：按安全区自己让"
        ),
      ],
    ],
  })

  return out
}

/** 整份报告压成一段文本：复制出去比截图更准，也省得人照着念。 */
function asText(groups: { group: string; rows: [string, string][] }[]): string {
  return groups
    .map((g) => `${g.group}\n${g.rows.map(([k, v]) => `  ${k}：${v}`).join("\n")}`)
    .join("\n\n")
}

export function DiagPanel() {
  const [groups, setGroups] = useState<{ group: string; rows: [string, string][] }[]>([])
  const [copied, setCopied] = useState(false)

  // 等两拍再量：第一帧字体和布局可能还没落定，量出来的是中间态。
  useEffect(() => {
    let alive = true
    const t1 = window.setTimeout(() => {
      if (!alive) return
      setGroups(snapshot())
    }, 350)
    return () => {
      alive = false
      window.clearTimeout(t1)
    }
  }, [])

  const text = useMemo(() => asText(groups), [groups])

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[9999] overflow-auto"
      style={{ background: "#ffffff", color: "#111111", fontFamily: "system-ui, -apple-system, sans-serif" }}
    >
      <div className="mx-auto flex max-w-[760px] flex-col gap-3 px-4 py-4">
        <div className="flex items-center justify-between gap-3 border-b pb-2" style={{ borderColor: "#d4d4d4" }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 500 }}>界面诊断</div>
            <div style={{ fontSize: 12, color: "#555555" }}>
              把这一页截图，或者点「复制全部」把文字发出来
            </div>
          </div>
          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              onClick={() => void copy()}
              style={{
                fontSize: 13,
                padding: "6px 12px",
                border: "1px solid #111111",
                borderRadius: 8,
                background: "#111111",
                color: "#ffffff",
              }}
            >
              {copied ? "已复制" : "复制全部"}
            </button>
            <button
              type="button"
              onClick={() => {
                // 关掉面板但不改地址：刷新一次就回到正常界面。
                window.location.replace(window.location.pathname)
              }}
              style={{ fontSize: 13, padding: "6px 12px", border: "1px solid #111111", borderRadius: 8 }}
            >
              关掉
            </button>
          </div>
        </div>

        {groups.length === 0 && <div style={{ fontSize: 13 }}>正在读取…</div>}

        {groups.map((g) => (
          <div key={g.group}>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>{g.group}</div>
            <div style={{ border: "1px solid #e5e5e5", borderRadius: 8 }}>
              {g.rows.map(([k, v], i) => (
                <div
                  key={k}
                  className="flex gap-3 px-3 py-1.5"
                  style={{
                    fontSize: 13,
                    borderTop: i === 0 ? "none" : "1px solid #eeeeee",
                    alignItems: "flex-start",
                  }}
                >
                  <span style={{ flex: "0 0 42%", color: "#555555" }}>{k}</span>
                  <span style={{ flex: "1 1 auto", wordBreak: "break-all", fontFamily: "ui-monospace, monospace" }}>
                    {v}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
