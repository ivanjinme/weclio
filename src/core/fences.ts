/** Conservatively ignore control directives even in indented code examples. */
export function fenceScanner() {
  let fence: string | undefined;
  return (line: string) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) fence = marker?.[1];
    else {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      return true;
    }
    return !!fence;
  };
}
