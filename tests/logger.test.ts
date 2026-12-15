import assert from "node:assert/strict";
import test from "node:test";
import { BotError, GrammyError, HttpError, type Context } from "grammy";
import { extractSafeErrorCode, log, logTelegramError } from "../src/logger.js";

test("network codes survive grammY, fetch and AggregateError wrappers", () => {
  const fetchError = Object.assign(new Error("private URL"), { name: "FetchError", code: "ETIMEDOUT" });
  const http = new HttpError("private message", fetchError);
  assert.equal(extractSafeErrorCode(http), "ETIMEDOUT");
  assert.equal(extractSafeErrorCode(new BotError(http, {} as Context)), "ETIMEDOUT");
  const api = new GrammyError("private", { ok: false, error_code: 429, description: "private" }, "sendMessage", {});
  assert.equal(extractSafeErrorCode(api), "429");
  assert.equal(extractSafeErrorCode(new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })), "UND_ERR_CONNECT_TIMEOUT");
  const aggregate = new AggregateError([{ code: "PRIVATE_TOKEN" }, { cause: { code: "ENETUNREACH" } }]);
  assert.equal(extractSafeErrorCode(aggregate), "ENETUNREACH");
  assert.equal(extractSafeErrorCode(Object.assign(aggregate, { code: "ECONNREFUSED" })), "ECONNREFUSED");
  for (const code of [400, 599, "EAI_AGAIN", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UND_ERR_SOCKET"])
    assert.equal(extractSafeErrorCode({ code }), String(code));
  for (const error_code of [399, 600, 400.5, NaN, Infinity]) assert.equal(extractSafeErrorCode({ error_code }), undefined);
});

test("error traversal is cycle-safe, bounded and resilient to throwing properties", () => {
  const cycle: Record<string, unknown> = {};
  cycle.error = cycle.cause = cycle;
  assert.equal(extractSafeErrorCode(cycle), undefined);
  const hostile = { get code() { throw new Error("private"); } };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(extractSafeErrorCode(new AggregateError([cycle, hostile, revoked.proxy, { code: "EPIPE" }])), "EPIPE");
  let deep: unknown = { code: "ETIMEDOUT" };
  for (let i = 0; i < 100; i++) deep = { cause: deep };
  assert.equal(extractSafeErrorCode(deep), undefined);
  assert.equal(extractSafeErrorCode({ errors: [...Array(100), { code: "ETIMEDOUT" }] }), undefined);
});

test("logger revalidates codes and never prints arbitrary fields, messages, URLs or tokens", t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  const token = "123456789:TEST_ONLY_PRIVATE_BOT_TOKEN";
  const url = "https://api.telegram.org/bot" + token + "/sendMessage";
  for (const code of ["PRIVATE_TOKEN", url, token, "ETIMEDOUT\n", "399", "600", "429.0", " 500", "500\n"]) {
    assert.equal(extractSafeErrorCode({ code, error_code: code, message: "ETIMEDOUT" }), undefined);
    log("telegram_error", { code });
  }
  logTelegramError({ message: url, stack: token, payload: { code: "ETIMEDOUT" }, description: "ECONNRESET" });
  for (const line of lines) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["event", "time"]);
  logTelegramError(new HttpError(url, { code: "ECONNRESET", message: token }));
  logTelegramError({ error_code: 503, description: url });
  assert.equal(JSON.parse(lines.at(-2)!).code, "ECONNRESET");
  assert.equal(JSON.parse(lines.at(-1)!).code, "503");
  assert.doesNotMatch(lines.join("\n"), /PRIVATE|TEST_ONLY|api\.telegram|ETIMEDOUT/);
});
