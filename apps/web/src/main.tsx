import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import "./index.css"
import App from "./App.tsx"
import { PlatformTheme } from "@/components/platform-theme"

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
    </ThemeProvider>
  </StrictMode>
)
