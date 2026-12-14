import { MAX_FRAME_BYTES } from "../core/ndjson.js";
export { MAX_FRAME_BYTES };
/** LF is the only delimiter. Decode UTF-8 only after a whole byte frame is present. */
export class JsonlDecoder {
  private buffer = Buffer.alloc(0);
  private length = 0;
  constructor(private emit: (frame: Record<string, unknown>) => void, private limit = MAX_FRAME_BYTES,
    private options: { eofTail?: boolean; inspectLine?: (text: string) => void } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid_frame_limit");
  }
  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const lf = chunk.indexOf(10, offset), end = lf < 0 ? chunk.length : lf;
      const size = end - offset;
      if (this.length + size > this.limit) throw new Error("frame_too_large");
      if (this.buffer.length < this.length + size) {
        const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(this.length + size, this.buffer.length * 2, 4096)));
        this.buffer.copy(next, 0, 0, this.length); this.buffer = next;
      }
      chunk.copy(this.buffer, this.length, offset, end); this.length += size;
      if (lf < 0) return;
      this.flush(); offset = lf + 1;
    }
  }
  end(): void {
    if (!this.length) return;
    if (!this.options.eofTail) throw new Error("incomplete_frame");
    this.flush();
  }
  private flush(): void {
    const length = this.length; this.length = 0;
    const bytes = this.buffer.subarray(0, length && this.buffer[length - 1] === 13 ? length - 1 : length);
    if (!bytes.length) return;
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim(); }
    catch { throw new Error("invalid_frame"); }
    if (!text) return;
    this.options.inspectLine?.(text);
    let frame: unknown;
    try { frame = JSON.parse(text); }
    catch { throw new Error("invalid_frame"); }
    if (!frame || typeof frame !== "object" || Array.isArray(frame))
      throw new Error("invalid_frame");
    this.emit(frame as Record<string, unknown>);
  }
}

export type TypedFrame = Record<string, unknown> & { type: string };
export function typedJsonl(emit: (frame: TypedFrame) => void, limit = MAX_FRAME_BYTES) {
  return new JsonlDecoder(frame => {
    if (typeof frame.type !== "string") throw new Error("invalid_frame");
    emit(frame as TypedFrame);
  }, limit);
}
