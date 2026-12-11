import { toast } from "sonner"

// 复制文本。
//
// 为什么不能只用 navigator.clipboard：飞牛上的页面走 http 局域网地址，
// 属于"非安全上下文"，这个接口根本不存在（window.isSecureContext 为 false）。
//
// 所以主路径是不依赖权限的老办法：造一个临时文本框、选中、execCommand("copy")。
//
// ⚠️ 这里踩过一个大坑，导致「点了复制、粘贴没内容」：
// 所有复制按钮都在弹窗（设置）或右键菜单（下载列表）里，而这类组件会把焦点
// **锁在自己内部**——焦点一旦跑到容器外面，它立刻把焦点拽回去。
// 早先临时文本框是挂在 document.body 上的，于是：
//   area.focus() → 焦点刚进去 → 被焦点锁拽回弹窗 → 选中的内容等于没选 → 复制到空串。
// 而且 execCommand 有时还返回 true，看起来"成功"，实际剪贴板是空的。
// 解法：把临时文本框放进那个正在锁焦点的容器里面，焦点就不用出这个圈了。
// 不在任何弹窗里时（比如工具栏上的复制），退回 body。

/** 找到当前正在锁焦点的容器；没有就退回 body。 */
function focusHost(): HTMLElement {
  const OVERLAY =
    '[role="dialog"][data-state="open"],' +
    '[role="alertdialog"][data-state="open"],' +
    '[role="menu"][data-state="open"],' +
    '[role="listbox"][data-state="open"]'

  // 优先跟着当前焦点走：焦点在哪个弹窗里，就放进哪个弹窗。
  const active = document.activeElement
  if (active instanceof Element) {
    const inside = active.closest(OVERLAY)
    if (inside instanceof HTMLElement) return inside
  }
  const open = document.querySelector(OVERLAY)
  return open instanceof HTMLElement ? open : document.body
}

/** 造一个临时文本框把文本塞进去再执行复制。必须在用户点击这一拍里同步跑完。 */
function copyIn(host: HTMLElement, text: string): boolean {
  const prev = document.activeElement as HTMLElement | null

  const area = document.createElement("textarea")
  area.value = text
  area.setAttribute("readonly", "")
  area.setAttribute("aria-hidden", "true")
  area.setAttribute("tabindex", "-1")
  // 不用 display:none / visibility:hidden——那样选不中，复制出来是空的。
  // 放在左上角、缩到 1px、全透明：肉眼看不见，但依然可选。
  // user-select 显式写 text：万一祖先元素上有 select-none，别让它继承下来。
  area.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;" +
    "outline:0;box-shadow:none;background:transparent;opacity:0;" +
    "z-index:-1;user-select:text;-webkit-user-select:text"
  host.appendChild(area)

  let ok = false
  try {
    // iframe 里框架自己没焦点时，先把焦点抢过来，否则 execCommand 必失败
    if (!document.hasFocus()) window.focus()
    area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, text.length)
    ok = document.execCommand("copy")
  } catch {
    ok = false
  }

  area.remove()
  // 把焦点还给原来那个元素，免得键盘操作断掉
  if (prev && typeof prev.focus === "function") {
    try {
      prev.focus({ preventScroll: true })
    } catch {
      /* 元素可能已经卸载，忽略 */
    }
  }
  return ok
}

/** 复制文本，返回是否成功。不做任何界面提示。 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false

  // 一、同步兜底：不受安全上下文限制，也不需要任何权限。
  // 先试弹窗/菜单内部（避开焦点锁），不行再试 body（不在弹窗里的场合）。
  const host = focusHost()
  if (copyIn(host, text)) return true
  if (host !== document.body && copyIn(document.body, text)) return true

  // 二、标准接口：只有 https 或 localhost 才有，作为最后的选择
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* 被权限策略挡住，只能认输 */
    }
  }

  return false
}

/** 复制文本，并弹出气泡告知结果。复制按钮一律走这个入口。 */
export async function copyWithToast(text: string, okText = "复制成功"): Promise<boolean> {
  if (!text) {
    toast.error("这里还没有内容可复制", { duration: 2600 })
    return false
  }
  const ok = await copyText(text)
  // 复制是轻动作，气泡一闪就够，别在屏幕上挂满四秒挡内容
  if (ok) toast.success(okText, { duration: 1600 })
  else toast.error("复制没成功，请手动选中内容后按 Ctrl+C", { duration: 3600 })
  return ok
}
