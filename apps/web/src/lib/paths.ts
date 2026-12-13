// 落地路径的处理：任务落地的可能是一个文件，也可能是一个文件夹（种子下多文件）。
// 飞牛的文件管理器把参数当「目录」打开，所以给它文件路径它会当成一个空目录钻进去。

import type { DownloadItem } from "@/lib/api"

/** 去掉末尾多余的斜杠，方便后面切分。 */
function clean(p: string): string {
  let s = p.trim()
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1)
  return s
}

/** 上一级目录；本来就在根上就原样返回。 */
export function parentDir(p: string): string {
  const s = clean(p)
  if (!s) return ""
  const i = s.lastIndexOf("/")
  if (i <= 0) return s
  return s.slice(0, i)
}

/** 最后一段的名字。 */
function baseName(p: string): string {
  const s = clean(p)
  const i = s.lastIndexOf("/")
  return i < 0 ? s : s.slice(i + 1)
}

/** 这条任务落地的是一个「文件」还是一个「文件夹」。
 *
 *  判断依据有两条，任一成立就算文件：
 *  ① 路径最后一段和任务名一模一样（引擎对单文件任务就是这么写的）；
 *  ② 最后一段带像样的扩展名（`.iso`、`.tar.xz`、`.mp4`）。
 *  种子下多文件时路径是文件夹，通常不带扩展名，于是走「是文件夹」这一支。
 */
export function landsOnFile(item: Pick<DownloadItem, "path" | "file">): boolean {
  const p = clean(item.path ?? "")
  if (!p) return false
  const last = baseName(p)
  if (!last) return false
  if (item.file && last === item.file) return true
  return /\.[A-Za-z0-9]{1,10}$/.test(last)
}

/** 「打开所在文件夹」该跳的目录。
 *
 *  文件 → 它的上一级（这样才看得见它本身）；文件夹 → 它自己。 */
export function folderToOpen(item: Pick<DownloadItem, "path" | "file">): string {
  const p = clean(item.path ?? "")
  if (!p) return ""
  return landsOnFile(item) ? parentDir(p) : p
}
