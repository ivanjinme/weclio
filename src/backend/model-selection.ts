import type { AgentBackend, ModelSelection, ModelSelectionInput, NativeModel } from "./types.js";

export const modelValue = (m: NativeModel) => m.provider + "/" + m.id;

// Both fields may contain '/'. Never infer a wire identity by splitting a display value.
export function nativeModel(models: readonly NativeModel[], value: string) {
  const match = models.find(m => modelValue(m) === value);
  if (match && models.some(m => m.provider !== match.provider && modelValue(m) === value)) return;
  return match;
}

// A nested provider must be pinned by a live session or a saved native identity.
// Legacy flat preferences alone cannot authorize a longer provider prefix.
function matchesProvider(provider: string, input: ModelSelectionInput) {
  if (input.inheritedProvider !== undefined) return provider === input.inheritedProvider;
  return input.inheritedModel === undefined || !provider.includes("/");
}

export function resolveModelSelection(current: NativeModel | undefined, available: readonly NativeModel[],
  input: ModelSelectionInput): ModelSelection | undefined {
  const { inheritedModel, inheritedProvider, requestedModel } = input;
  const provider = inheritedModel === undefined ? inheritedProvider ?? current?.provider : nativeModel(available, inheritedModel)?.provider;
  if (!provider || !matchesProvider(provider, input)) return;
  const models = new Map<string, string>();
  const foreign = new Set<string>();
  for (const m of available) {
    if (m.provider === provider) models.set(modelValue(m), m.id);
    else foreign.add(modelValue(m));
  }
  // Colliding labels cannot safely round-trip through saved preferences or callbacks.
  for (const value of foreign) models.delete(value);
  const qualify = (value: string) => {
    if (foreign.has(value)) return;
    if (models.has(value)) return value;
    const local = provider + "/" + value;
    if (models.has(local)) return local;
    // Keep unknown IDs distinct from cross-provider requests for error reporting.
    if (value.startsWith(provider + "/") || !value.includes("/")) return value;
  };
  const selectedModel = requestedModel && qualify(requestedModel);
  if (requestedModel && !selectedModel) return;
  return { provider, models, selectedModel, currentModel: current && modelValue(current), sameProvider: current?.provider === provider };
}

/** Only a catalog-confirmed native pair can be saved or inherited from a live session. */
export function confirmedSelection(selected: ModelSelection | undefined, expectedModel?: string) {
  try {
    if (!selected || selected.sameProvider !== true) return;
    const { provider, currentModel, models } = selected;
    if (!provider.trim() || !currentModel || (expectedModel !== undefined && currentModel !== expectedModel)) return;
    if (models.has(currentModel)) return { provider, currentModel };
  } catch { /* An unreadable injected selection cannot attest to the live identity. */ }
}

/** No resolver means an unscoped backend. A resolver returning undefined denies selection. */
export function backendModelResolver(client: AgentBackend): AgentBackend["resolveModelSelection"] {
  let resolve: AgentBackend["resolveModelSelection"], snapshot: AgentBackend["getModelSnapshot"];
  try {
    resolve = client.resolveModelSelection;
    if (!resolve) snapshot = client.getModelSnapshot;
    if (!resolve && !snapshot && client.capabilities.kind !== "pi") return;
  } catch { return () => undefined; }

  return (sessionId, input) => {
    try {
      if (resolve) {
        const selected = resolve.call(client, sessionId, input);
        // Older injected resolvers may ignore the new provider pin.
        if (!selected || !matchesProvider(selected.provider, input)) return;
        return selected;
      }
      // v2.4 headless clients expose the native pair but not the resolver.
      const state = snapshot?.call(client, sessionId);
      if (!state || !Array.isArray(state.available)) return;
      const valid = (m: NativeModel) => typeof m.provider === "string" && !!m.provider.trim() && typeof m.id === "string" && !!m.id.trim();
      if ((state.current && !valid(state.current)) || !state.available.every(valid)) return;
      return resolveModelSelection(state.current, state.available, input);
    } catch { return undefined; }
  };
}
