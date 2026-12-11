export const PRESENT_FILES_TOOL = "present_files";

export interface DeliveredFile {
  /** Absolute path to a live workspace file, not a snapshot or an access grant. */
  path: string;
  description?: string;
}

export interface SessionDelivery {
  id: string;
  /** Zero-based index into the messages in the same SessionContext. */
  afterMessageIndex: number;
  status: "completed" | "failed" | "stopped";
  files: DeliveredFile[];
}
