/** Telegram/native/skill commands require a complete first token, not a path prefix. */
export const SLASH_COMMAND = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:@([A-Za-z0-9_]+))?(?=\s|$)/;
