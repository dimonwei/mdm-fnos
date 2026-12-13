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
