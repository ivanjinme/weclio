import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Desktop 自定义协议和 Web HTTP 宿主读取同一份静态产物。
const root = fileURLToPath(new URL("./", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };
let piVersion = "unknown";
try {
  piVersion = (JSON.parse(readFileSync(new URL("./node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8")) as { version: string }).version;
} catch { /* 未安装 Pi 时保持 unknown */ }

export default defineConfig({
  root: fileURLToPath(new URL("./desktop", import.meta.url)),
  base: "./",
  plugins: [react()],
  // Service 连接信息由宿主在运行时下发。
  define: {
    "process.env.NEXT_PUBLIC_APP_VERSION": JSON.stringify(version),
    "process.env.NEXT_PUBLIC_PI_VERSION": JSON.stringify(piVersion),
  },
  resolve: {
    alias: { "@": root },
  },
  build: {
    outDir: fileURLToPath(new URL("./build/desktop-ui", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    // 静态 Desktop 从本地磁盘加载，没有下载成本；index 包约 2.9MB（gzip 929KB）是当前基线，
    // 包含 React、组件库与 Markdown 渲染依赖。Mermaid/编辑器已按需分包。
    // 真正的降幅需要把消息渲染器改成按需加载（会影响 Web），不能在配置层伪装。
    chunkSizeWarningLimit: 3000,
  },
});
