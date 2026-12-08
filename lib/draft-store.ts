import { composerText, type ComposerPart } from "./composer";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

export interface ChatDraft {
  parts: ComposerPart[];
  images: ChatDraftImage[];
}

const emptyDraft: ChatDraft = { parts: [], images: [] };

function isEmpty(draft: ChatDraft): boolean {
  return !composerText(draft.parts) && !draft.images.length;
}

export function createComposerDraft() {
  let state = { input: emptyDraft, rejected: [] as ChatDraft[] };
  const listeners = new Set<() => void>();
  function publish(next: typeof state) {
    state = next;
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    edit(update: (input: ChatDraft) => ChatDraft) {
      publish({ ...state, input: update(state.input) });
    },
    // 准备阶段如果已改稿，不提交旧版本，也不清当前稿。
    take(input: ChatDraft) {
      if (state.input !== input) return false;
      publish({ ...state, input: emptyDraft });
      return true;
    },
    reject(input: ChatDraft) {
      if (isEmpty(state.input)) publish({ ...state, input });
      else publish({ ...state, rejected: [...state.rejected, input] });
    },
    resolveRejected(draft: ChatDraft, restore: boolean) {
      if (restore && !isEmpty(state.input)) return;
      publish({ input: restore ? draft : state.input, rejected: state.rejected.filter((item) => item !== draft) });
    },
    hasInput: () => !isEmpty(state.input) || state.rejected.length > 0,
  };
}

const drafts = new Map<string, ReturnType<typeof createComposerDraft>>();

export function composerDraft(key: string) {
  const existing = drafts.get(key);
  if (existing) return existing;
  const draft = createComposerDraft();
  drafts.set(key, draft);
  return draft;
}

export function hasChatDrafts(): boolean {
  for (const draft of drafts.values()) {
    if (draft.hasInput()) return true;
  }
  return false;
}

export function clearDraft(key: string): void {
  drafts.delete(key);
}

// 首次落盘只是换地址，编辑器和进行中的提交继续用同一个草稿。
export function moveDraft(from: string, to: string): void {
  const draft = drafts.get(from);
  if (!draft) return;
  drafts.delete(from);
  drafts.set(to, draft);
}
