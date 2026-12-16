import assert from "node:assert/strict";
import test from "node:test";
import { getSecretRegistryRevision, redactSecrets, redactStreamingSecrets, registerSecret } from "../src/core/secrets.js";
import { turnText, TurnTracker } from "../src/bridge/session/turn-tracker.js";

const hidden = "[credential hidden]";
const body = "0123456789abcdefghij";
const pem = "-----BEGIN RSA PRIVATE KEY-----\nfixture\n\nmore data\n-----END RSA PRIVATE KEY-----";
const samples = [
  "sk-" + body, "sk-ant-" + body + "_-", "AIza" + body + "-_",
  ...[..."pousr"].map(c => "gh" + c + "_" + body), "github_pat_" + body + "_abc",
  "AKIA" + "AB09".repeat(4), "ASIA" + "09XY".repeat(4),
  "Authorization: Bearer " + body, "aUtHoRiZaTiOn:\t bEaReR  0123456789._~+/=-",
  pem, "-----BEGIN PRIVATE KEY-----\nunfinished", "-----BEGIN EC PRIVATE KEY-----",
];

test("vendor keys, authorization headers and private keys stay hidden at every stream cut", () => {
  for (const token of samples) {
    const input = "Answer: " + token;
    assert.equal(redactSecrets(input), "Answer: " + hidden);
    for (let cut = 1; cut <= token.length; cut++) {
      const partial = "Answer: " + token.slice(0, cut);
      assert.equal(redactStreamingSecrets(partial), "Answer: " + hidden, token.slice(0, 4) + " cut " + cut);
      assert.equal(redactStreamingSecrets(partial + token.slice(cut)), "Answer: " + hidden);
    }
    assert.equal(redactSecrets(redactSecrets(input)), "Answer: " + hidden);
    const tracker = new TurnTracker(() => {}, () => {}, { maxOutputChars: 10 });
    const turn = tracker.register("session", 1);
    tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: input } });
    assert.equal(turnText(turn), "Answer: " + hidden + "\n\n[output truncated]");
  }
  assert.equal(redactSecrets("Authorization: Bearer " + body + "\nRepeated: " + body), hidden + "\nRepeated: " + hidden);
  assert.equal(redactSecrets(pem + " OK " + pem + "\nafter"), hidden + " OK " + hidden + "\nafter");
  assert.equal(redactSecrets("before " + samples.slice(0, 12).join(", ") + " after"),
    "before " + samples.slice(0, 12).map(() => hidden).join(", ") + " after");
});

test("non-credentials and short resolved prefixes survive, including common identifiers and URLs", () => {
  for (const value of [
    "abcdef0123".repeat(4), "cfe448c7-1b7d-4846-8c42-c19269a89fe4", "007f".repeat(16),
    "const task = 'task-" + body + "';", "not_sk-" + body, "https://example.org/task-" + body + "?v=1",
    "ordinary words", "testing", "Authorization: Basic " + body, "-----BEGIN PUBLIC KEY-----\ncontent\n-----END PUBLIC KEY-----\n",
  ]) {
    assert.equal(redactSecrets(value), value);
    assert.equal(redactStreamingSecrets(value), value);
  }
  for (const prefix of ["s", "sk", "sk-", "sk-ant-", "AIza", "github_pat_", "AKIA", "Authorization: Bearer short", "-----BEGIN"]) {
    assert.equal(redactSecrets(prefix), prefix);
    assert.equal(redactStreamingSecrets(prefix + "!"), prefix + "!");
  }
});

test("exact, escaped and generic ranges merge without leaking fragments", () => {
  const secret = 'fixture"\\\nvalue', revision = getSecretRegistryRevision();
  registerSecret(secret);
  registerSecret(secret);
  assert.equal(getSecretRegistryRevision(), revision + 1);
  for (const value of [secret, JSON.stringify(secret).slice(1, -1)]) {
    assert.equal(redactSecrets(value), hidden);
    for (let i = 1; i <= value.length; i++) assert.equal(redactStreamingSecrets(value.slice(0, i)), hidden);
  }
  registerSecret("sk-" + body.slice(0, 10));
  assert.equal(redactSecrets("sk-" + body), hidden);
  assert.equal(redactStreamingSecrets("sk-" + body.slice(0, 16)), hidden);
  registerSecret(body + "!suffix");
  assert.equal(redactSecrets("sk-" + body + "!suffix"), hidden);
});
