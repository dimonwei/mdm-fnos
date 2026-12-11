import fs from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

/**
 * 版本号只认打包清单（packaging/fpk/manifest），构建时读一次写成常量。
 *
 * 为什么不运行时去后端要：开源声明在断网、引擎没起来的场景也要能看，
 * 每次都发请求多一层失败可能。为什么不手写在代码里：会跟清单对不上，
 * 之前首页徽章就吃过这个亏。
 */
function readManifestVersion(): string {
  // 从 apps/web 往上两级是仓库根
  const manifest = path.resolve(import.meta.dirname, "../../packaging/fpk/manifest")
  try {
    const text = fs.readFileSync(manifest, "utf8")
    const m = text.match(/^\s*version\s*=\s*(\S+)/m)
    return m ? m[1] : "未知"
  } catch {
    // 单独把前端拎出去构建时读不到清单，不该让构建直接挂掉
    return "未知"
  }
}

// https://vite.dev/config/
export default defineConfig({
  // 网关按子路径转发，静态资源用相对路径，打包后才能在任何前缀下加载。
  base: "./",
  define: {
    __APP_VERSION__: JSON.stringify(readManifestVersion()),
  },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    // 本地调试时把接口请求转给中间层。
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8710",
        changeOrigin: true,
      },
    },
  },
})
