import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

import { MAX_FRAME_BYTES } from "../backend/jsonl.js";
export { MAX_FRAME_BYTES };

/** Keep original whitespace, CRLF and an unterminated final frame. Count wire bytes,
 * including UTF-8 sequences split between chunks, before decoding. */
export async function* ndjsonFrames(input: Readable, limit = MAX_FRAME_BYTES): AsyncGenerator<string> {
  let decoder = new StringDecoder("utf8"), pieces: string[] = [], bytes = 0;
  for await (const chunk of input) {
    const data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(10, start), end = newline < 0 ? data.length : newline + 1;
      bytes += end - start;
      if (bytes > limit) throw new Error("frame_too_large");
      pieces.push(decoder.write(data.subarray(start, end)));
      if (newline >= 0) {
        pieces.push(decoder.end());
        yield pieces.join("");
        decoder = new StringDecoder("utf8"); pieces = []; bytes = 0;
      }
      start = end;
    }
  }
  if (bytes) { pieces.push(decoder.end()); yield pieces.join(""); }
}

/** Single-consumer serial queue: the pump never reads the next frame until this
 * write AND any drain complete. Thus pending output cannot grow without bound. */
export async function writeSerial(output: Writable, data: string | Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let written = false, drained = false;
    const cleanup = () => { output.off("error", failed); output.off("close", closed); output.off("drain", drain); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error("pipe_closed"));
    const done = () => { if (written && drained) { cleanup(); resolve(); } };
    const drain = () => { drained = true; done(); };
    output.once("error", failed); output.once("close", closed); output.once("drain", drain);
    if (output.destroyed || output.writableEnded) { closed(); return; }
    try {
      drained = output.write(data, error => {
        // Node emits 'error' after the failed write callback. Keep its listener
        // until that event, even though the caller can already observe rejection.
        if (error) { reject(error); return; }
        written = true; done();
      });
      done();
    } catch (error) { failed(error as Error); }
  });
}
