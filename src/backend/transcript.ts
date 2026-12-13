import { constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { closeQuietly } from "../core/safe-fs.js";

/** Native JSONL may be huge. Read bounded windows from a single regular, unaliased file. */
export function transcript(file: string, limit: number, both = false, budget?: { remaining: number }) {
  if (realpathSync(file) !== file) throw new Error("unsafe_transcript");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error("unsafe_transcript");
    const bytes = Math.min(stat.size, both ? 2 * limit + 1 : limit);
    if (budget && (budget.remaining -= bytes) < 0) throw new Error("scan_budget");
    function read(offset: number, length: number) {
      const data = Buffer.allocUnsafe(length);
      for (let pos = 0; pos < length;) {
        const n = readSync(fd, data, pos, length - pos, offset + pos);
        if (!n) throw new Error("short_transcript");
        pos += n;
      }
      return data;
    }
    const split = both && stat.size > bytes;
    const head = read(0, split ? limit : bytes);
    // Keep one lookbehind byte; discard partial lines before decoding UTF-8.
    const tail = split ? read(stat.size - limit - 1, limit + 1) : head;
    const end = fstatSync(fd);
    if (end.size !== stat.size || end.nlink !== 1 || end.mtimeMs !== stat.mtimeMs) throw new Error("transcript_changed");
    return { head, tail, stat };
  } finally { closeQuietly(fd); }
}
