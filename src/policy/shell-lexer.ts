// Deliberately shallow: unsupported syntax gets a single approval, never recursive parsing.
export interface LexedSegment {
  words: string[];
  outputRedirects: string[];
  inputRedirects: string[];
  pipedIn: boolean;
  expansions?: string[];
}
export const FAIL_CLOSED_CMD = "__wanda_fail_closed__";
export const MAX_SHELL_PARSE_DEPTH = 3; // approval-safety's explicit sh -c wrappers
export const MAX_SHELL_PARSE_SEGMENTS = 512;
export const MAX_SHELL_COMMAND_CHARS = 65_536;
export interface ParseBudget { segments: number; overflow: boolean }

const prefixes = new Set(["if", "elif", "then", "else", "while", "until", "do", "{", "!", "coproc"]);
const wrappers = new Set(["exec", "env", "command", "builtin", "nohup", "time", "nice", "timeout", "gtimeout"]);
const duration = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/;
const assignment = /^[A-Za-z_]\w*=/;
const ambiguous = { cmd: FAIL_CLOSED_CMD, args: [] };

export function unwrapCommand(words: string[], wrapperPath?: (kind: "chdir" | "output", path: string) => void): { cmd: string; args: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i++]!;
    if (assignment.test(word) || prefixes.has(word)) continue;
    const cmd = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
    if (!cmd || cmd === "eval" || cmd === "case" || cmd.includes("$")) return ambiguous;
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

const segment = (pipedIn: boolean): LexedSegment => ({ words: [], outputRedirects: [], inputRedirects: [], pipedIn });

export function parseShellSegments(command: string, depth = 0, budget: ParseBudget = { segments: 0, overflow: false }): LexedSegment[] {
  const fail = () => {
    budget.overflow = true;
    return [{ ...segment(false), words: [FAIL_CLOSED_CMD] }];
  };
  if (budget.overflow || depth > MAX_SHELL_PARSE_DEPTH || command.length > MAX_SHELL_COMMAND_CHARS ||
      /[\x00\x60]|[$<>]\(/.test(command)) return fail();

  const expansion = /\$(?:\{[!#]?([A-Za-z_]\w*)|([A-Za-z_]\w*))/y;
  const result: LexedSegment[] = [];
  let part = segment(false), redirect: string[] | undefined;
  let quote = "", word = "", started = false;
  const flush = () => {
    if (!started) return;
    (redirect ?? part.words).push(word);
    redirect = undefined; started = false; word = "";
  };
  for (let i = 0; i <= command.length; i++) {
    const c = command[i] ?? "\n", next = command[i + 1];
    if (c === "\\" && quote !== "'") {
      if (!next) return fail();
      if (next === "\n") { i++; continue; }
      if (next === "\r" && command[i + 2] === "\n") { i += 2; continue; }
      if (quote && !/["\\$\x60]/.test(next)) word += "\\";
      word += next; started = true; i++; continue;
    }
    // Record only expandable names, before unquoting erases literal dollars.
    if (c === "$" && quote !== "'") {
      expansion.lastIndex = i;
      const match = expansion.exec(command);
      if (match) (part.expansions ??= []).push(match[1] ?? match[2]!);
    }
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === "#" && !started) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (c === "(" || c === ")" || (c === "<" && next === "<")) return fail();
    if (c === ">" || c === "<" || (c === "&" && next === ">")) {
      if (!redirect && /^\d+$/.test(word)) { started = false; word = ""; }
      flush();
      if (redirect) return fail();
      redirect = c === "<" && next !== ">" ? part.inputRedirects : part.outputRedirects;
      if (c === "&") i++;
      if (/[>&|]/.test(command[i + 1] ?? "")) i++;
      continue;
    }
    if (c === "\n" || c === ";" || c === "|" || c === "&") {
      flush();
      if (redirect) return fail();
      if (part.words.length || part.inputRedirects.length || part.outputRedirects.length) {
        if (++budget.segments > MAX_SHELL_PARSE_SEGMENTS || unwrapCommand(part.words)?.cmd === FAIL_CLOSED_CMD) return fail();
        result.push(part);
        part = segment(c === "|" && next !== "|");
      } else if (c !== "\n") return fail();
      if ((c === "|" || c === "&") && (next === c || next === "&")) i++;
    } else if (/\s/.test(c)) flush();
    else { word += c; started = true; }
  }
  return quote || part.pipedIn ? fail() : result;
}
