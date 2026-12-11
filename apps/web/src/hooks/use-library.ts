import { useCallback, useEffect, useRef, useState } from "react"
import {
  ApiError,
  command,
  fetchList,
  type ActAnswer,
  type AddAnswer,
  type Command,
  type ListAnswer,
} from "@/lib/api"

/** 与后台的连接状态。 */
export type Conn = "starting" | "live" | "down"

/**
 * 列表指纹：只含会显示的字段，变了才 setState。
 *
 * 为什么是滚动哈希而不是拼字符串：原来的写法把所有行拼成一个长串再比对，
 * 任务上千条时每次轮询要拼出几十 KB 的字符串、外加一个同样长的中间数组。
 * 每秒一次、7×24 地跑，这份开销是持续占着的。这里全是整数运算，内存是常数。
 *
 * 字段一个不少：宁可多算几个字符，也不能漏掉某个会变的字段——
 * 漏了就是界面停在旧数据上，而这种 bug 极难复现。
 */
function signature(list: ListAnswer): number {
  let h = 2166136261 // FNV-1a 的偏移基数
  const mixNum = (n: number) => {
    h = Math.imul(h ^ (n | 0), 16777619)
  }
  const mixText = (s: string) => {
    for (let i = 0; i < s.length; i++) mixNum(s.charCodeAt(i))
  }

  for (const d of list.downloads) {
    mixNum(d.id)
    mixText(d.status)
    mixNum(d.downloaded)
    mixNum(d.speed)
    mixNum(d.size ?? -1)
    mixNum(d.left ?? -1)
    mixText(d.error ?? "")
    mixText(d.file)
    mixText(d.category)
    mixText(d.path)
    mixText(d.url)
    mixText(d.added ?? "")
  }
  for (const q of list.queues) {
    mixText(q.name)
    mixNum(q.running ? 1 : 0)
  }
  for (const c of list.categories) {
    mixText(c.key)
    mixText(c.name)
  }
  mixNum(list.speed)
  mixNum(list.free ?? -1)
  return h
}

export interface Library {
  list: ListAnswer | null
  conn: Conn
  error: string | null
  /** 立刻重取一次。 */
  refresh: () => Promise<void>
  /** 执行一个动作（暂停/开始/删除…），返回引擎应答。 */
  act: (action: NonNullable<Command["action"]>, ids: number[]) => Promise<ActAnswer>
  /** 加一个任务。 */
  add: (cmd: Command) => Promise<AddAnswer>
}

/** 轮询间隔：失联时更勤（引擎可能刚重启完）。 */
const INTERVAL_LIVE = 1000
const INTERVAL_DOWN = 700
/** 后台窗口放慢。 */
const INTERVAL_HIDDEN = 4000
/**
 * 一直没变化就逐步退避，最多到 3 秒。
 *
 * 为什么不一刀切改成 2 秒：正在下载时每秒都有新数字（速度、进度、剩余时间），
 * 指纹每次都变，退避根本不会启动，界面照样是 1 秒一刷——这是对的，
 * 那时候用户正盯着速度看。
 *
 * 只有全都停下来（全完成、全暂停、空列表）时才退到 3 秒。那种时候本来没什么可看，
 * 而 NAS 上的 CPU 和电费是 7×24 在花的。
 */
const INTERVAL_MAX = 3000
const BACKOFF_STEP = 400

export function useLibrary(): Library {
  const [list, setList] = useState<ListAnswer | null>(null)
  const [conn, setConn] = useState<Conn>("starting")
  const [error, setError] = useState<string | null>(null)

  const sigRef = useRef<number | null>(null)
  /** 连续多少次没变化，用来算退避间隔。 */
  const unchangedRef = useRef(0)
  /** 正在飞的那一次请求；null 表示当前空闲。 */
  const pendingRef = useRef<Promise<void> | null>(null)
  const goneRef = useRef(false)
  const connRef = useRef<Conn>("starting")
  const timerRef = useRef<number | null>(null)
  const tickRef = useRef<() => Promise<void>>(async () => {})

  /**
   * 取一次列表。
   *
   * 正在飞的那一次会被直接复用，不会并发两次；调用方拿到的也是那一次的结果。
   * 有了这个，"想立刻刷新"就不用去问"好了没"了——直接等它。
   */
  const tick = useCallback((): Promise<void> => {
    if (goneRef.current) return Promise.resolve()
    if (pendingRef.current) return pendingRef.current

    const run = (async () => {
      try {
        const payload = await fetchList()
        if (goneRef.current) return

        // 桥说「跟上一版一模一样」：连 JSON 都不用解析，直接把退避往前推。
        // 这是列表静止时的常态——每秒问一次，答回来的只有几十个字节。
        if (payload.unchanged) {
          connRef.current = "live"
          setConn("live")
          setError(null)
          if (unchangedRef.current < 64) unchangedRef.current += 1
          return
        }

        const answer = payload.answer
        if (!answer) return
        const sig = signature(answer)
        // 变了才 setState。
        if (sig !== sigRef.current) {
          sigRef.current = sig
          unchangedRef.current = 0
          setList(answer)
        } else if (unchangedRef.current < 64) {
          // 封顶：万一以后拿它做别的计算，也不会无限增长。
          unchangedRef.current += 1
        }
        connRef.current = "live"
        setConn("live")
        setError(null)
      } catch (e) {
        // 失联时保留上一次的列表，不清空。
        connRef.current = "down"
        setConn("down")
        setError(e instanceof ApiError ? e.message : "引擎失联")
      } finally {
        pendingRef.current = null
      }
    })()

    pendingRef.current = run
    return run
  }, [])

  tickRef.current = tick

  // 一次结束才排下一次，不并发。
  useEffect(() => {
    goneRef.current = false
    let stopped = false

    const loop = async () => {
      if (stopped) return
      await tickRef.current()
      if (stopped) return
      const delay = document.hidden
        ? INTERVAL_HIDDEN
        : connRef.current === "down"
          ? INTERVAL_DOWN
          : Math.min(INTERVAL_MAX, INTERVAL_LIVE + unchangedRef.current * BACKOFF_STEP)
      timerRef.current = window.setTimeout(() => void loop(), delay)
    }

    void loop()

    return () => {
      stopped = true
      goneRef.current = true
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  // 重新可见时立刻刷新，不先显示旧数据。
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) void tickRef.current()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => document.removeEventListener("visibilitychange", onVisible)
  }, [])

  const refresh = useCallback(async () => {
    // 等正在飞的那一次收尾，再取一次新的。
    //
    // 原来是"每 25 毫秒问一遍有没有在飞"，最多问 40 次。那是一次纯空转：
    // 白烧几十个定时器，而真正要的只是"等它一下"。现在直接等那个 promise。
    const flying = pendingRef.current
    if (flying) await flying
    await tickRef.current()
  }, [])

  const act = useCallback(async (action: NonNullable<Command["action"]>, ids: number[]) => {
    const answer = await command<ActAnswer>({ action, ids })
    // 动作后立刻重取，不等下一个轮询周期。
    await refresh()
    return answer ?? { done: [], skipped: [] }
  }, [refresh])

  const add = useCallback(
    async (cmd: Command) => {
      // 加任务要解析页面地址，超时放宽。
      const answer = await command<AddAnswer>(cmd, 20000)
      await refresh()
      return answer ?? { pending: false }
    },
    [refresh]
  )

  return { list, conn, error, refresh, act, add }
}
