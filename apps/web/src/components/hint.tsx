"use client"

import * as React from "react"
import { Info } from "lucide-react"
import { Tooltip as TooltipPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"

/**
 * 悬停说明。
 *
 * 为什么要有这个东西：早先把一段段解释直接铺在界面上，一屏里挤着七八段灰字，
 * 看起来又乱又不专业。现在解释一律收进气泡——鼠标移到那个小圆点上才出来，
 * 不看的时候界面上只有一个安静的图标。
 *
 * 和 ui/tooltip 的区别：那个是给按钮用的单行短提示（深色底、inline-flex、不换行）。
 * 这里的说明动辄两三行，需要浅色底、可换行、左对齐，所以单独做一套，
 * 不去改公共组件，免得把工具栏上的短提示也带歪。
 */
export function Hint({
  text,
  label = "说明",
  className,
  side = "top",
}: {
  /** 气泡里的内容。可以是字符串，也可以放列表之类的结构。 */
  text: React.ReactNode
  /** 无障碍名称，读屏时念出来。 */
  label?: string
  className?: string
  side?: "top" | "right" | "bottom" | "left"
}) {
  return (
    <TooltipPrimitive.Root delayDuration={140}>
      <TooltipPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={label}
          // 不提交、不冒泡：说明图标可能落在表单里或可点击的行里，
          // 点它不应该触发外面那些动作。
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          className={cn(
            "inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full",
            "text-muted-foreground/60 transition-colors",
            "hover:bg-muted hover:text-foreground",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            className
          )}
        >
          <Info className="size-3" aria-hidden />
        </button>
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          collisionPadding={10}
          className={cn(
            "z-[60] max-w-[19rem] rounded-lg border bg-popover px-3 py-2",
            "text-left text-[11.5px] leading-relaxed font-normal text-popover-foreground",
            "shadow-md",
            "data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95",
            "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          )}
        >
          {text}
          <TooltipPrimitive.Arrow className="z-[60] size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] border-r border-b bg-popover fill-popover" />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}

/**
 * 标题后面跟一个说明图标的排版。设置页里的每一张卡片都用这个，
 * 省得每处都写一遍 flex 对齐。
 */
export function HintTitle({
  title,
  text,
  className,
}: {
  title: React.ReactNode
  text?: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn("flex items-center gap-1.5", className)}>
      <h3 className="text-[12px] font-medium text-foreground">{title}</h3>
      {text ? <Hint text={text} label={typeof title === "string" ? title + " 的说明" : "说明"} /> : null}
    </div>
  )
}
