// Offline official-CLI-shaped fixture, including non-ACP probes and worker cleanup.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
if (args.includes("worker")) {
  process.on("SIGTERM", () => {});
  process.stdout.write("ready\n");
  setInterval(() => {}, 1000);
} else if (!args.includes("acp") && process.env.FIXTURE_GENERIC !== "1") {
  if (process.env.FIXTURE_SIGNAL) process.kill(process.pid, process.env.FIXTURE_SIGNAL);
  else {
    process.stdout.write(JSON.stringify({ args, token: "TELEGRAM_BOT_TOKEN" in process.env,
      ids: "TELEGRAM_ALLOWED_USER_IDS" in process.env, choice: process.env.FIXTURE_CHOICE }) + "\n");
    process.exitCode = Number(process.env.FIXTURE_EXIT ?? 0);
  }
} else {
  process.stderr.write("fixture authentication diagnostic\n");
  if (process.env.FIXTURE_GROUP === "true") {
    const worker = spawn(process.execPath, [import.meta.filename, "worker"], { stdio: ["ignore", "pipe", "ignore"] });
    worker.stdout.once("data", () => send({ method: "fixture/ready", params: { pid: process.pid, worker: worker.pid } }));
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
  } else send({ method: "fixture/ready", params: { pid: process.pid } });
  if (process.env.FIXTURE_BLOCKED_INPUT === "true") {
    // Never consume stdin; parent EOF/signal must still release the blocked writer.
    setInterval(() => {}, 1000);
  } else {
  let count = 0;
  const input = createInterface({ input: process.stdin });
  const chunk = (sessionId, text) => send({ method: "session/update", params: { sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  input.on("line", line => {
    const frame = JSON.parse(line), { id, method, params = {} } = frame;
    if (method === "session/new") send({ id, result: { sessionId: "s" + ++count } });
    else if (method === "session/load" || method === "session/resume") {
      if (method === "session/load") chunk(params.sessionId, "REPLAY_NOT_ARCHIVED");
      send({ id, result: {} });
    } else if (method === "session/prompt") {
      chunk(params.sessionId, "你好🙂 "); chunk(params.sessionId, "complete reply");
      send({ id, result: { stopReason: params.cancel ? "cancelled" : "end_turn", echo: params, extension: "untouched" } });
    } else if (method === "fixture/env") send({ id, result: { args,
      token: "TELEGRAM_BOT_TOKEN" in process.env, ids: "TELEGRAM_ALLOWED_USER_IDS" in process.env,
      choice: process.env.FIXTURE_CHOICE } });
    else if (method === "fixture/adapter") send({ id, result: {
      args, caller: process.env.FIXTURE_CALLER, agent: process.env.WANDA_AGENT_SUBPROCESS,
      home: process.env.WANDA_HOME, route: JSON.parse(process.env.WANDA_RUNTIME_ROUTE),
      leaked: ["FIXTURE_PRIVATE", "FIXTURE_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS",
        "WANDA_PROFILE", "WANDA_BOT", "WANDA_ENV_FILE", "AGY_BOT_ENV_FILE", "AGY_BINARY", "AGENT_BACKEND",
        "STATE_FILE", "DEFAULT_CWD", "ACP_PROXY_SOURCE", "GEMINI_API_KEY", "GEMINI_FALLBACK_API_KEY"].filter(k => k in process.env),
    } });
    else if (method === "fixture/oversize") {
      process.stdout.write("x".repeat(16 * 1024 * 1024 + 1));
    } else if (method === "fixture/exit") {
      // Large last response must drain through the proxy even when the child exits.
      send({ id, result: { tail: "尾🙂".repeat(100_000) } });
      input.close(); process.stdin.destroy(); process.exitCode = 7;
    } else if (method) send({ id, result: { echo: frame } });
  });
  }
}
