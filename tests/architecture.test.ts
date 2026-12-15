import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

type Graph = Map<string, Set<string>>;

// Parse source, not dist: type-only edges still count at ownership boundaries.
function dependencies(files: Map<string, string>) {
  const all: Graph = new Map(), runtime: Graph = new Map(), eager: Graph = new Map();
  // Keep packages and loader usage separate from the local module graph.
  const nonPortable = new Map<string, Set<string>>();
  for (const [file, text] of files) {
    const loads = new Set<string>();
    nonPortable.set(file, loads);
    function scan(code: string, kind: ts.ScriptKind, staticEdges?: Set<string>): Set<string> {
      const imports = new Set<string>();
      function edge(specifier: ts.Node | undefined, isStatic = false) {
        if (!specifier || !ts.isStringLiteralLike(specifier)) return;
        if (!/^\.\.?\//.test(specifier.text)) {
          loads.add(specifier.text);
          return;
        }
        const target = posix.join(posix.dirname(file), specifier.text.replace(/\.js$/, ".ts"));
        assert.ok(files.has(target), `Unresolved local import: ${file} -> ${target}`);
        imports.add(target);
        if (isStatic) staticEdges?.add(target);
      }
      function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) edge(node.moduleSpecifier, true);
        else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) edge(node.argument.literal);
        else if (ts.isExternalModuleReference(node)) {
          loads.add("require");
          edge(node.expression, true);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          loads.add("import()");
          edge(node.arguments[0]);
        } else if (ts.isIdentifier(node) && (node.text === "require" || node.text === "getBuiltinModule")) {
          loads.add(node.text);
        } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
          edge(node.arguments[0], true);
        }
        ts.forEachChild(node, visit);
      }
      visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, kind));
      return imports;
    }
    all.set(file, scan(text, ts.ScriptKind.TS));
    // Let TypeScript elide type-only imports, including unmarked imports used
    // exclusively in type positions. Preserve ESM and literal lazy imports.
    const js = ts.transpileModule(text, { fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext } });
    const staticEdges = new Set<string>();
    runtime.set(file, scan(js.outputText, ts.ScriptKind.JS, staticEdges));
    eager.set(file, staticEdges);
  }
  return { all, runtime, eager, nonPortable };
}

function closure(graph: Graph, entry: string) {
  const visited = new Set([entry]);
  for (const file of visited) for (const dependency of graph.get(file)!) visited.add(dependency);
  return visited;
}

function piViolations(all: Graph, nonPortable: Graph) {
  const result: string[] = [];
  for (const file of closure(all, "backend/pi/extension.ts")) {
    if (file === "logger.ts" || file === "config.ts" || /^backend\/.*client\.ts$/.test(file)) result.push(file);
    for (const load of nonPortable.get(file)!) result.push(`${file} -> ${load}`);
  }
  return result.sort();
}

// Tarjan SCCs, including single-module self imports. Sort paths for actionable diffs.
function cycles(graph: Graph) {
  const index = new Map<string, number>(), low = new Map<string, number>(), active = new Set<string>();
  const stack: string[] = [], result: string[][] = [];
  function visit(file: string) {
    const id = index.size;
    index.set(file, id); low.set(file, id); stack.push(file); active.add(file);
    for (const target of graph.get(file)!) {
      if (!index.has(target)) {
        visit(target);
        low.set(file, Math.min(low.get(file)!, low.get(target)!));
      } else if (active.has(target)) low.set(file, Math.min(low.get(file)!, index.get(target)!));
    }
    if (low.get(file) !== id) return;
    const group: string[] = [];
    do {
      const member = stack.pop()!;
      group.push(member); active.delete(member);
    } while (group.at(-1) !== file);
    if (group.length > 1 || graph.get(file)!.has(file)) result.push(group.sort());
  }
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return result.sort();
}

function bridgeCliFiles(graph: Graph) {
  return [...graph.keys()].filter(path => path.startsWith("bridge/") && /[/-]cli(?:\.ts$|[/-])/.test(path));
}

function violations(graph: Graph) {
  const result: string[] = [];
  for (const [from, imports] of graph) for (const to of imports) {
    const entry = from === "cli.ts" || from === "index.ts" || from === "app.ts" || from.startsWith("commands/");
    const proxy = to === "acp-proxy.ts" || to.startsWith("acp-proxy/");
    const sourceAdapter = /^backend\/([^/]+)\//.exec(from)?.[1];
    const targetAdapter = /^backend\/([^/]+)\//.exec(to)?.[1];
    if ((!entry && to.startsWith("commands/")) ||
        (!entry && from !== "core-runtime.ts" && !from.startsWith("runtime/") && to.startsWith("runtime/")) ||
        (to === "app.ts" && from !== "index.ts" && from !== "commands/cli/run.ts") ||
        to === "cli.ts" || to === "index.ts" || to === "core-runtime.ts" ||
        (from.startsWith("core/") && !to.startsWith("core/")) ||
        (from.startsWith("policy/") && !/^(core|policy)\//.test(to)) ||
        (/^(backend|bridge|runtime|mcp)\//.test(from) && (proxy || to.startsWith("telegram/"))) ||
        (from.startsWith("backend/") && /^(bridge|mcp)\//.test(to)) ||
        (sourceAdapter && targetAdapter && sourceAdapter !== targetAdapter) ||
        (/^(mcp|telegram|bridge)\//.test(from) && targetAdapter) ||
        (from.startsWith("bridge/") && (to === "core/args.ts" || to.startsWith("mcp/"))) ||
        (/^bridge\/(memory|knowledge|skills|review)\//.test(from) && /^bridge\/(session|cron)\//.test(to)) ||
        (from.startsWith("bridge/skills/") && to.startsWith("bridge/review/")) ||
        (from.startsWith("bridge/knowledge/") && to.startsWith("bridge/memory/"))) {
      result.push(`${from} -> ${to}`);
    }
  }
  return result.sort();
}

test("architecture check catches runtime cycles and type-only boundary leaks", () => {
  const { all, runtime } = dependencies(new Map([
    ["a.ts", `import { type T, b } from './b.js'; import type { Lock } from './commands/lock.js'; b();`],
    ["b.ts", `export * from './a.js'; export { type Lock } from './commands/lock.js';`],
    ["commands/lock.ts", `import { type T } from '../a.js'; import { b } from '../b.js'; type Handler = typeof b;`],
  ]));
  assert.deepEqual(cycles(runtime), [["a.ts", "b.ts"]]);
  assert.deepEqual(runtime.get("commands/lock.ts"), new Set());
  assert.deepEqual(runtime.get("b.ts"), new Set(["a.ts"]));
  assert.deepEqual(cycles(all), [["a.ts", "b.ts", "commands/lock.ts"]]);
  assert.deepEqual(violations(all), ["a.ts -> commands/lock.ts", "b.ts -> commands/lock.ts"]);
});

test("lazy imports and re-exports cannot bypass module boundaries", () => {
  const { all, runtime } = dependencies(new Map([
    ["backend/pi/client.ts", `const load = () => import('../agy/client.js');`],
    ["backend/agy/client.ts", `export type { T } from '../claude/client.js';`],
    ["backend/claude/client.ts", ""],
    ["backend/shared.ts", `import '../mcp/server.js';`],
    ["mcp/server.ts", `export * from '../acp-proxy/proxy.js';`],
    ["acp-proxy/proxy.ts", ""],
    ["policy/rule.ts", `import type { T } from '../backend/shared.js'; import './pure.js'; import '../core/value.js';`],
    ["policy/pure.ts", ""], ["core/value.ts", ""],
    ["bridge/session/a.ts", `import '../../backend/pi/client.js'; import '../../telegram/ui.js';`],
    ["bridge/memory/a.ts", `export * from '../session/a.js';`],
    ["telegram/ui.ts", `import "../backend/pi/client.js";`],
    ["bridge/skills/audit.ts", `export * from '../review/format.js';`],
    ["bridge/review/format.ts", ""],
    ["bridge/knowledge/fs.ts", `type Row = import('../memory/history.js').HistoryRow;`],
    ["bridge/memory/history.ts", ""],
  ]));
  assert.deepEqual(violations(runtime), [
    "backend/pi/client.ts -> backend/agy/client.ts",
    "backend/shared.ts -> mcp/server.ts",
    "bridge/memory/a.ts -> bridge/session/a.ts",
    "bridge/session/a.ts -> backend/pi/client.ts",
    "bridge/session/a.ts -> telegram/ui.ts",
    "bridge/skills/audit.ts -> bridge/review/format.ts",
    "mcp/server.ts -> acp-proxy/proxy.ts",
    "telegram/ui.ts -> backend/pi/client.ts",
  ]);
  assert.deepEqual(violations(all), [...violations(runtime),
    "backend/agy/client.ts -> backend/claude/client.ts",
    "bridge/knowledge/fs.ts -> bridge/memory/history.ts",
    "policy/rule.ts -> backend/shared.ts",
  ].sort());
});

test("entry points, command adapters and runtime assembly stay outside lower layers", () => {
  const { all, eager } = dependencies(new Map([
    ["cli.ts", `import './barrel.js'; const run = () => import('./commands/cli/run.js');`],
    ["barrel.ts", `export * from './commands/tool.js'; require('./mcp/entry.js');`],
    ["mcp/entry.ts", ""],
    ["commands/tool.ts", ""],
    ["commands/cli/run.ts", `const start = () => import('../../app.js');`],
    ["app.ts", ""],
    ["runtime/create-core.ts", `import '../commands/tool.js';`],
    ["backend/shared.ts", `export type { Core } from '../runtime/create-core.js';`],
    ["bridge/cli.ts", `import '../core/args.js';`],
    ["core/args.ts", `import type { Policy } from '../policy/rule.js';`],
    ["policy/rule.ts", ""],
    ["bridge/memory/history-cli.ts", ""], ["bridge/skills/cli/run.ts", ""],
    ["bridge/cli-memory.ts", ""], ["bridge/client.ts", ""],
  ]));
  assert.deepEqual([...closure(eager, "cli.ts")], ["cli.ts", "barrel.ts", "commands/tool.ts", "mcp/entry.ts"]);
  assert.deepEqual(bridgeCliFiles(all), ["bridge/cli.ts", "bridge/memory/history-cli.ts", "bridge/skills/cli/run.ts", "bridge/cli-memory.ts"]);
  assert.deepEqual(violations(all), [
    "backend/shared.ts -> runtime/create-core.ts",
    "barrel.ts -> commands/tool.ts",
    "bridge/cli.ts -> core/args.ts",
    "core/args.ts -> policy/rule.ts",
    "runtime/create-core.ts -> commands/tool.ts",
  ]);
});

test("Pi portability checks follow re-exports and catch side effects, types and computed loads", () => {
  const { all, nonPortable } = dependencies(new Map([
    ["backend/pi/extension.ts", `export * from '../../policy.js';`],
    ["policy.ts", `import 'node:fs'; export type { T } from 'zod'; import 'other';
      import type { Config } from './config.js'; import './logger.js'; import './backend/pi/rpc-client.js';
      const load = name => import(name); const read = name => require(name);`],
    ["config.ts", ""], ["logger.ts", ""], ["backend/pi/rpc-client.ts", ""],
    ["unrelated.ts", `import 'node:path';`],
  ]));
  assert.deepEqual(piViolations(all, nonPortable), [
    "backend/pi/rpc-client.ts", "config.ts", "logger.ts",
    "policy.ts -> import()", "policy.ts -> node:fs", "policy.ts -> other", "policy.ts -> require", "policy.ts -> zod",
  ]);
});

test("src dependency boundaries and cycles including types", t => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts"));
  const { all, runtime, eager, nonPortable } = dependencies(new Map(files.map(file => [file.replaceAll("\\", "/"), readFileSync(`src/${file}`, "utf8")])));
  const count = (g: Graph) => [...g.values()].reduce((n, edges) => n + edges.size, 0);
  const groups = cycles(all);
  t.diagnostic(`${files.length} files; ${count(runtime)} runtime edges; ${count(all)} edges and ${groups.length} SCCs including types`);
  assert.deepEqual(cycles(runtime), []);
  assert.deepEqual(groups, []);
  assert.deepEqual(violations(all), []);
  for (const [file, loads] of nonPortable) {
    if (file.startsWith("core/") || file.startsWith("policy/")) assert.deepEqual([...loads].filter(name => !name.startsWith("node:")), [], file);
  }
  assert.deepEqual(all.get("policy/brain-tools.ts"), new Set());
  assert.deepEqual(nonPortable.get("policy/brain-tools.ts"), new Set());
  assert.deepEqual(piViolations(all, nonPortable), []);
  const headless = closure(all, "core-runtime.ts");
  assert.deepEqual([...headless].filter(path => /^(telegram|commands)\//.test(path) || path === "index.ts" || path === "app.ts"), []);
  assert.deepEqual(bridgeCliFiles(all), []);
  assert.ok(runtime.get("commands/cli/run.ts")?.has("app.ts"));
  assert.ok(!eager.get("commands/cli/run.ts")?.has("app.ts"));
  // --help and --version must not eagerly load command implementations, even via barrels.
  const startup = closure(eager, "cli.ts");
  const deferred = new Set(["index.ts", "app.ts", "core-runtime.ts", "mcp/entry.ts", "acp-proxy/proxy.ts"]);
  assert.deepEqual([...startup].filter(path => path.startsWith("commands/") || deferred.has(path)), []);
});
