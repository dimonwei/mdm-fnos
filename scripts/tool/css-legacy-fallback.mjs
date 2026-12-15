#!/usr/bin/env node
// 给构建产物补一层「老内核对不上」的兜底。
//
// 起因：飞牛 App 的安卓网页视图是 Chromium 104，不认 oklch()（需 111）也不认 color-mix()（需 111）。
// 主题色改回十六进制之后，颜色本身活了，但 Tailwind 用透明度修饰符时爱写
// color-mix(in oklab, var(--x) N%, transparent) —— 老内核会把整条声明判废，
// 结果底色、描边在触屏机上一片透明（卡片没底、按钮没色、滚动条看不见）。
//
// 等价关系很直接：把不透明色按 N% 与 transparent 混合，得到的就是同一个颜色、alpha=N%。
// 所以这里把 color-mix 全部改写成 rgb(r g b / N%)，塞进 @supports not (...) 里追加到文件末尾：
// 认 color-mix 的浏览器根本不会读这段，老内核才用得上。
//
// 用法：node scripts/tool/css-legacy-fallback.mjs <css 文件>

import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

let file = process.argv[2]
if (!file) {
  console.error("用法：node scripts/tool/css-legacy-fallback.mjs <css 文件 或 dist/assets 目录>")
  process.exit(1)
}

// 传目录时自动找 index-*.css：构建产物带指纹，写在 npm 脚本里就不好传文件名了，
// 而且 cmd.exe 不展开通配符，索性让脚本自己找。
if (statSync(file).isDirectory()) {
  const hit = readdirSync(file).find((n) => /^index-.*\.css$/.test(n))
  if (!hit) {
    console.error(`${file} 里没找到 index-*.css`)
    process.exit(1)
  }
  file = join(file, hit)
}

const css = readFileSync(file, "utf8")

// ── 1. 取两套主题变量（只认十六进制与 rgb()，其它一律跳过） ──────────────
function palette(blockPattern) {
  const out = new Map()
  for (const block of css.matchAll(blockPattern)) {
    for (const [, name, raw] of block[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+)/g)) {
      const value = raw.trim()
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)
      if (hex) {
        const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1]
        out.set(name, { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 })
        continue
      }
      const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[\/,]\s*([\d.]+)(%?))?\s*\)$/i.exec(value)
      if (rgb) {
        let a = rgb[4] === undefined ? 1 : Number(rgb[4])
        if (rgb[5] === "%") a /= 100
        out.set(name, { r: +rgb[1], g: +rgb[2], b: +rgb[3], a })
      }
    }
  }
  return out
}

const light = palette(/:root\s*\{([^}]*)\}/g)
const dark = palette(/\.dark\s*\{([^}]*)\}/g)

const MIX = /color-mix\(\s*in\s+ok(?:lab|lch)\s*,\s*var\(\s*(--[a-z0-9-]+)\s*\)\s*([\d.]+)%\s*,\s*transparent\s*\)/gi

function fallbackValue(decl, tab) {
  const hit = MIX.exec(decl)
  MIX.lastIndex = 0
  if (!hit) return null
  const base = tab.get(hit[1])
  if (!base) return null
  const alpha = (base.a * Number(hit[2])) / 100
  const a = Math.round(alpha * 1000) / 1000
  return decl.replace(hit[0], `rgb(${base.r} ${base.g} ${base.b} / ${(a * 100).toFixed(1).replace(/\.0$/, "")}%)`)
}

// ── 2. 逐条规则扫，记下「选择器 → 需要补的声明」 ───────────────────────
// 用花括号配平走一遍：叶子规则体里不含花括号，所以弹出时拿到的那段就是这个规则的全部声明。
const collected = new Map() // key: 外层条件 + 选择器 → 声明数组
let stats = { rules: 0, decls: 0, skipped: 0 }

function record(atRules, selector, body) {
  // 只保留 @media 这类真正的条件，丢掉 @layer 与 @supports：
  //   @layer —— 末尾这段不带层，未分层样式本来就压过分层样式，不需要复刻；
  //   @supports —— Tailwind 把 color-mix 那句放在 @supports (color: color-mix(...)) 里，
  //               兜底块要是跟着套进去就自相矛盾了（既要求不认又要求认），永远不生效。
  const conditions = atRules.filter((s) => s.startsWith("@media"))
  const decls = []
  for (const part of body.split(";")) {
    const cut = part.indexOf(":")
    if (cut < 0) continue
    const prop = part.slice(0, cut).trim()
    const value = part.slice(cut + 1).trim()
    if (!prop || !MIX.test(value)) continue
    MIX.lastIndex = 0
    const darkOnly = /:is\(\.dark \*\)|^\.dark[\s\\:]/.test(selector)
    const lightValue = fallbackValue(value, light)
    const darkValue = fallbackValue(value, dark)
    if (!lightValue) {
      stats.skipped++
      continue
    }
    // 选择器本身已经限定了深色，只补深色一档；否则浅深各补一条。
    if (!darkOnly) decls.push({ scope: "light", prop, value: lightValue })
    if (darkValue) decls.push({ scope: "dark", prop, value: darkValue })
    stats.decls++
  }
  if (!decls.length) return
  stats.rules++
  const key = conditions.join("|") + "@@" + selector
  if (!collected.has(key)) collected.set(key, { atRules: conditions, selector, decls })
}

{
  const stack = []
  let start = 0
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    if (ch === "{") {
      stack.push(css.slice(start, i).trim())
      start = i + 1
    } else if (ch === "}") {
      const selector = stack.pop()
      const body = css.slice(start, i)
      if (selector && !selector.startsWith("@")) {
        record(stack.filter((s) => s.startsWith("@")), selector, body)
      }
      start = i + 1
    }
  }
}

// ── 3. 拼成 @supports 块（保持原规则所在的条件嵌套） ─────────────────────
const groups = new Map() // atRules 串 → { atRules, light: [], dark: [] }
for (const { atRules, selector, decls } of collected.values()) {
  const key = atRules.join("|")
  if (!groups.has(key)) groups.set(key, { atRules, light: [], dark: [] })
  const g = groups.get(key)
  for (const d of decls) {
    const rule = `${selector}{${d.prop}:${d.value}}`
    if (d.scope === "dark") g.dark.push(`.dark ${rule}`)
    else g.light.push(rule)
  }
}

function wrap(atRules, inner) {
  let out = inner
  for (let i = atRules.length - 1; i >= 0; i--) out = `${atRules[i]}{${out}}`
  return out
}

const pieces = []
for (const g of groups.values()) {
  pieces.push(wrap(g.atRules, g.light.join("")))
  if (g.dark.length) pieces.push(wrap(g.atRules, g.dark.join("")))
}

const block = pieces.length
  ? `\n/* 老内核兜底：Chromium 104 不认 color-mix()，这段只在认不出时生效 */\n` +
    `@supports not (color: color-mix(in srgb, red, blue)){${pieces.join("")}}\n`
  : ""

if (!block) {
  console.log(`${file}：没有需要兜底的 color-mix，未改动`)
  process.exit(0)
}

if (css.includes("老内核兜底：Chromium 104")) {
  console.log(`${file}：已有兜底块，先重建再跑（避免叠两层）`)
  process.exit(1)
}

writeFileSync(file, css + block, "utf8")
console.log(`${file}：补了 ${stats.decls} 条声明，覆盖 ${stats.rules} 条规则；跳过 ${stats.skipped} 条（变量不在两套主题里）`)
