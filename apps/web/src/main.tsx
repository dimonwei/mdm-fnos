import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import "./index.css"
import App from "./App.tsx"
import { DiagPanel } from "@/components/diag-panel"
import { PlatformTheme } from "@/components/platform-theme"

// 地址栏带 ?diag=1 就叠一块诊断面板。它盖在页面上面而不是替换页面：
// 要量的正是列表那套列宽和触屏判据，底下这一页必须照常画出来。
const diag = new URLSearchParams(window.location.search).get("diag") === "1"

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* 主题只有一套：next-themes 管 class，PlatformTheme 把飞牛桌面的选择喂给它。 */}
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      storageKey="mdm-theme"
      disableTransitionOnChange
    >
      <PlatformTheme />
      <App />
      {diag && <DiagPanel />}
    </ThemeProvider>
  </StrictMode>
)
