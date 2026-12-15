import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AgyBackend } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { temp, until } from "./fixture-helpers.js";

const script = `
const fs = require("node:fs"), file = process.argv[1];
let text = "";
process.stdin.on("data", data => {
  text += data;
  let i;
  while ((i = text.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(text.slice(0, i)); text = text.slice(i+1);
    fs.appendFileSync(file, frame.method + "\\n");
    if (frame.method === "initialize") {
      process.stdin.pause();
      const timer = setInterval(() => { if (fs.existsSync(file+".go")) { clearInterval(timer); process.stdin.resume(); } }, 2);
    }
    if (frame.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } }));
  }
});`;
for (const action of ["abort", "timeout", "reset", "close", "cancel", "stall-only", "stall-retry"] as const)
  test("Agy: queued prompt withdrawn under real pipe pressure: " + action, async t => {
    const trace = resolve(temp(t), "trace");
    const wire = new StdioTransport({ binary: process.execPath, args: ["-e", script, trace] });
    const stall = action.startsWith("stall"), notices: string[] = [];
    const client = new AgyBackend(() => wire, 2000, undefined, {
      stallRecoveryEnabled: stall, stallTimeoutMs: 25, stallBackoffBaseMs: 1, stallMaxRetries: action === "stall-only" ? 0 : 2,
    });
    client.onNotice((_, code) => notices.push(code));
    t.after(() => client.dispose());
    await client.ensureConnected();
    const blocked = wire.send({ jsonrpc: "2.0", method: "filler", params: { data: "x".repeat(4 * 1024 * 1024) } }).catch(() => {});
    await until(() => wire["proc"].child.stdin.writableNeedDrain);
    const controller = new AbortController();
    let sent = false;
    const req = client.prompt("s", "must not arrive", { signal: stall ? undefined : controller.signal, onSent: () => { sent = true; },
      timeoutMs: action === "timeout" ? 20 : 2000 });
    const rejected = assert.rejects(req.promise, { sent: false, message: action === "reset" ? "backend_reset" :
      action === "timeout" ? "rpc_timeout" : "rpc_aborted" });
    await new Promise<void>(r => setImmediate(r));
    const done = action === "abort" ? controller.abort() : action === "reset" ? client.forceReset("test") :
      action === "close" ? client.closeSession("s") : action === "cancel" ? client.cancel("s") : undefined;
    await rejected;
    writeFileSync(trace + ".go", "");
    await Promise.all([blocked, done]);
    if (action !== "reset") {
      await wire.send({ jsonrpc: "2.0", method: "barrier" });
      await until(() => readFileSync(trace, "utf8").includes("barrier"));
    }
    assert.doesNotMatch(readFileSync(trace, "utf8"), /session\/prompt/);
    assert.equal(sent, false);
    if (stall) {
      assert.match(readFileSync(trace, "utf8"), /session\/cancel/);
      assert.deepEqual(notices, [action === "stall-only" ? "stallCancelOnly" : "stallRecovering", "stallAborted"]);
    }
  });

test("shared stdio: bounded exit drain accepts a tail frame and reclaims descendants holding stdout", { timeout: 8000 }, async t => {
  const code = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:42,result:true})+"\\\\n");setInterval(()=>{},15000)'],
      {stdio:['ignore','inherit','ignore']});
    child.unref();
  `;
  const wire = new StdioTransport({ binary: process.execPath, args: ["-e", code] });
  t.after(() => wire.close());
  const events: string[] = [];
  wire.onMessage(frame => events.push(String(frame.id)));
  wire.onError(reason => events.push(reason));
  await until(() => !wire.usable);
  assert.deepEqual(events, ["42", "backend_pipe_failed"]);
  await wire.close();
  assert.throws(() => process.kill(-wire.pid!, 0), { code: "ESRCH" });
});
