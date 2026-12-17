// Bounded shell subset. Ambiguous syntax produces one approval for the whole command.
type ShellFailure = "heredoc" | "command_substitution" | "backtick" | "process_substitution" | "subshell" |
  "unclosed_quote" | "parse_budget" | "dynamic_target" | "wrapper_option" | "eval_or_case" | "other";
export interface LexedSegment {
  line: number;
  failure?: ShellFailure;
  words: string[];
  wordLines: number[];
  substitutions?: { script: string; line: number; segments: LexedSegment[] }[];
  heredoc?: { body: string; line: number };
  outputRedirects: string[];
  inputRedirects: string[];
  pipedIn: boolean;
  expansions?: string[];
}
export const FAIL_CLOSED_CMD = "__wanda_fail_closed__";
// Raw NUL is rejected before lexing, so a literal can never forge this marker.
export const DYNAMIC = "\0";
export const MAX_SHELL_PARSE_DEPTH = 3;
export const MAX_SHELL_PARSE_SEGMENTS = 512;
export const MAX_SHELL_COMMAND_CHARS = 65_536;
export interface ParseBudget { segments: number; chars: number; overflow: boolean }

const prefixes = new Set(["if", "elif", "then", "else", "while", "until", "do", "{", "!", "coproc"]);
const wrappers = new Set(["exec", "env", "command", "builtin", "nohup", "time", "nice", "timeout", "gtimeout"]);
const duration = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/;
const assignment = /^[A-Za-z_]\w*=/;
const ambiguous = { cmd: FAIL_CLOSED_CMD, args: [], failure: "wrapper_option" as const };

export function unwrapCommand(words: string[], wrapperPath?: (kind: "chdir" | "output", path: string) => void): { cmd: string; args: string[]; failure?: ShellFailure } | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i++]!;
    if (assignment.test(word) || prefixes.has(word)) continue;
    const cmd = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
    if (cmd === "eval" || cmd === "case") return { ...ambiguous, failure: "eval_or_case" };
    if (!cmd || cmd.includes("$") || word.includes(DYNAMIC)) return { ...ambiguous, failure: "dynamic_target" };
    if (!wrappers.has(cmd)) return { cmd, args: words.slice(i) };
    while (i < words.length) {
      const flag = words[i]!;
      if (cmd === "env" && assignment.test(flag)) { i++; continue; }
      if (!flag.startsWith("-")) break;
      i++;
      if (flag === "--") break;
      // Never guess where a wrapper's option arguments end (especially env -S).
      if (cmd === "timeout" || cmd === "gtimeout") {
        if (/^(?:-v|--verbose|--preserve-status|--foreground)$/.test(flag)) continue;
        const option = /^(-[sk]|--signal|--kill-after)(.*)$/.exec(flag);
        if (!option || (flag.startsWith("--") && option[2] && !option[2].startsWith("="))) return ambiguous;
        const value = option[2] ? option[2].replace(/^=/, "") : words[i++];
        const valid = option[1] === "-k" || option[1] === "--kill-after" ? duration : /^(?:[a-z]+|\d+)$/i;
        if (!value || !valid.test(value)) return ambiguous;
      } else if (cmd === "env") {
        if (/^(?:-C|--chdir(?:=|$))/.test(flag)) {
          const dir = flag === "-C" || flag === "--chdir" ? words[i++] : flag.replace(/^(?:-C|--chdir=)/, "");
          if (!dir) return ambiguous;
          wrapperPath?.("chdir", dir);
        } else if (/^(?:-u|--unset)$/.test(flag)) i++;
        else if (!/^(?:-[i0v]*|-u.+|--(?:ignore-environment|null|verbose)|--unset=.+)$/.test(flag)) return ambiguous;
      } else if (cmd === "exec") {
        if (/^-[cl]*a$/.test(flag)) i++;
        else if (!/^-[cl]+$/.test(flag)) return ambiguous;
      } else if (cmd === "time" && /^(?:-o|--output(?:=|$))/.test(flag)) {
        const path = flag === "-o" || flag === "--output" ? words[i++] : flag.replace(/^(?:-o=?|--output=)/, "");
        if (!path) return ambiguous;
        wrapperPath?.("output", path);
      } else if (cmd === "time" && /^(?:-f|--format)$/.test(flag)) i++;
      else if (cmd === "nice" && /^(?:-n|--adjustment)$/.test(flag)) i++;
      else if (!/^(?:-[pvV]+|-(?:n)?-?\d+|--adjustment=-?\d+)$/.test(flag)) return ambiguous;
    }
    if (cmd === "env") {
      // After --, assignments still modify the environment, not the command name.
      while (i < words.length && assignment.test(words[i]!)) i++;
      if (i >= words.length) return { cmd, args: [] };
    }
    if (cmd === "timeout" || cmd === "gtimeout") {
      if (!duration.test(words[i++] ?? "") || !words[i] || words[i]!.startsWith("-")) return ambiguous;
    }
  }
}

const segment = (pipedIn: boolean): LexedSegment =>
  ({ line: 0, words: [], wordLines: [], outputRedirects: [], inputRedirects: [], pipedIn });

export function parseShellSegments(command: string, depth = 0, budget: ParseBudget = { segments: 0, chars: 0, overflow: false },
  firstLine = 1): LexedSegment[] {
  let i = 0, line = firstLine, failure: LexedSegment | undefined;
  function fail(reason: ShellFailure = "other", at = line): undefined {
    budget.overflow = true;
    failure = { ...segment(false), line: at, failure: reason, words: [FAIL_CLOSED_CMD] };
  }
  const expansion = /\$(?:\{[!#]?([A-Za-z_]\w*)|([A-Za-z_]\w*))/y;
  const delimiter = /<<(-?)[ \t]*'([A-Za-z0-9_][\w.-]{0,127})'(?=$|[\s;|&<>])/y;

  // Nested substitutions use the same cursor, so quotes, comments and literal
  // bodies can never disagree with a separate search for the closing parenthesis.
  function scan(level: number, opening?: number): LexedSegment[] | undefined {
    const result: LexedSegment[] = [];
    let part = segment(false), redirect: string[] | undefined;
    let pending: { owner: LexedSegment; token: string; tabs: boolean; line: number } | undefined;
    let quote = "", quoteLine = line, word = "", wordLine = 0;
    const start = () => { part.line ||= line; wordLine ||= line; };
    const flush = () => {
      if (!wordLine) return;
      if (!redirect) part.wordLines.push(wordLine);
      (redirect ?? part.words).push(word);
      redirect = undefined; wordLine = 0; word = "";
    };
    for (; i <= command.length; i++) {
      if (command[i - 1] === "\n") line++;
      const c = command[i] ?? "\n", next = command[i + 1];
      if (c === "\\" && quote !== "'") {
        if (!next) return fail();
        if (next === "\n") { i++; continue; }
        if (next === "\r" && command[i + 2] === "\n") { i += 2; continue; }
        start();
        if (quote && !/["\\$\x60]/.test(next)) word += "\\";
        word += next; i++; continue;
      }
      if (quote !== "'") {
        if (c === "\x60") return fail("backtick");
        if ((c === "<" || c === ">") && next === "(") return fail("process_substitution");
        if (c === "$" && next === "(") {
          if (command[i + 2] === "(") return fail("command_substitution");
          if (level >= MAX_SHELL_PARSE_DEPTH) return fail("parse_budget");
          start();
          const at = line, begin = i + 2;
          i = begin;
          const segments = scan(level + 1, at);
          if (!segments) return;
          if ((budget.chars += i - begin) > MAX_SHELL_COMMAND_CHARS) return fail("parse_budget", at);
          (part.substitutions ??= []).push({ script: command.slice(begin, i), line: at, segments });
          word += DYNAMIC;
          continue;
        }
        if (c === "$") {
          expansion.lastIndex = i;
          const match = expansion.exec(command);
          if (match) (part.expansions ??= []).push(match[1] ?? match[2]!);
        }
      }
      if (quote) {
        if (c === quote) quote = "";
        else word += c;
        continue;
      }
      if (c === "'" || c === '"') { start(); quoteLine = line; quote = c; continue; }
      if (c === "#" && !wordLine) {
        while (i + 1 < command.length && command[i + 1] !== "\n") i++;
        continue;
      }
      if (c === "(" || c === ")" && opening === undefined) return fail("subshell");
      if (c === ">" || c === "<" || (c === "&" && next === ">")) {
        part.line ||= line;
        if (!redirect && /^\d+$/.test(word)) { wordLine = 0; word = ""; }
        flush();
        if (c === "<" && next === "<") {
          delimiter.lastIndex = i;
          const match = delimiter.exec(command);
          if (pending || redirect || !match) return fail("heredoc");
          pending = { owner: part, token: match[2]!, tabs: !!match[1], line };
          i = delimiter.lastIndex - 1;
          continue;
        }
        if (redirect) return fail();
        redirect = c === "<" && next !== ">" ? part.inputRedirects : part.outputRedirects;
        if (c === "&") i++;
        if (/[>&|]/.test(command[i + 1] ?? "")) i++;
        continue;
      }
      if (c === "\n" || c === ";" || c === "|" || c === "&" || c === ")") {
        flush();
        if (redirect) return fail();
        if (part.words.length || part.inputRedirects.length || part.outputRedirects.length || pending?.owner === part) {
          if (++budget.segments > MAX_SHELL_PARSE_SEGMENTS) return fail("parse_budget", part.line);
          const exec = unwrapCommand(part.words);
          if (exec?.cmd === FAIL_CLOSED_CMD) {
            if (pending?.owner === part && exec.failure === "eval_or_case") return fail("heredoc", pending.line);
            part.failure = exec.failure ?? "other";
          }
          result.push(part);
          part = segment(c === "|" && next !== "|");
        } else if (c !== "\n" && c !== ")") return fail();
        if (c === ")") {
          if (pending) return fail("heredoc", pending.line);
          if (part.pipedIn || !result.length) return fail("command_substitution", opening);
          return result;
        }
        if (c === "\n" && pending) {
          const begin = i + 1, bodyLine = line + 1;
          for (;;) {
            if (i >= command.length) return fail("heredoc", pending.line);
            const from = i + 1, end = command.indexOf("\n", from);
            i = end < 0 ? command.length : end;
            line++;
            const raw = command.slice(from, i);
            if ((pending.tabs ? raw.replace(/^\t+/, "") : raw) !== pending.token) continue;
            const body = command.slice(begin, from);
            pending.owner.heredoc = { body: pending.tabs ? body.replace(/^\t+/gm, "") : body, line: bodyLine };
            pending = undefined;
            break;
          }
        }
        if ((c === "|" || c === "&") && (next === c || next === "&")) i++;
      } else if (/\s/.test(c)) flush();
      else { start(); word += c; }
    }
    if (quote) return fail("unclosed_quote", quoteLine);
    if (opening !== undefined) return fail("command_substitution", opening);
    return part.pipedIn ? fail() : result;
  }

  if (budget.overflow || !Number.isInteger(depth) || depth < 0 || depth > MAX_SHELL_PARSE_DEPTH ||
      (budget.chars += command.length) > MAX_SHELL_COMMAND_CHARS) fail("parse_budget");
  else if (command.includes("\0")) fail("other", firstLine + command.slice(0, command.indexOf("\0")).split("\n").length - 1);
  else {
    const parsed = scan(depth);
    if (parsed) return parsed;
  }
  return [failure!];
}
