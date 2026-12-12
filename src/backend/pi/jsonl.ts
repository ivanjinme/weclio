import { JsonlDecoder } from "../jsonl.js";
import { MAX_FRAME_BYTES } from "../framing.js";
export { MAX_FRAME_BYTES };
export type PiFrame = Record<string, unknown> & { type: string };

export class PiJsonlDecoder extends JsonlDecoder {
  constructor(emit: (frame: PiFrame) => void, limit = MAX_FRAME_BYTES) {
    super(frame => {
      if (typeof frame.type !== "string") throw new Error("invalid_frame");
      emit(frame as PiFrame);
    }, limit);
  }
}
