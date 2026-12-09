import { fileURLToPath } from "node:url";

// 开发模式继续使用原来的隔离状态目录，但启动与已安装 Web 相同的入口。
process.env.WECLIO_AGENT_STATE_DIR ??= fileURLToPath(new URL("../build/dev-service-state", import.meta.url));
if (process.env.WECLIO_DEV_AGENT_DIR) process.env.PI_CODING_AGENT_DIR = process.env.WECLIO_DEV_AGENT_DIR;
process.env.PORT = process.env.WECLIO_DEV_UI_PORT ?? process.env.PORT ?? "8888";
process.env.WECLIO_NO_OPEN ??= "1";
await import("../bin/weclio-web.js");
