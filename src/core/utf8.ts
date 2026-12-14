/** Back up to the last complete code point before decoding a bounded prefix. */
export function truncateUtf8(data: Buffer, maxBytes: number): string {
  let end = Math.min(data.length, maxBytes);
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  return data.subarray(0, end).toString("utf8");
}

export function truncateUtf8Lines(text: string, maxBytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= maxBytes) return text;
  const prefix = truncateUtf8(data, maxBytes);
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}
