import type { AgentBackend, ModelSelection, ModelSelectionInput, NativeModel } from "./types.js";

export const modelValue = (m: NativeModel) => m.provider + "/" + m.id;

// Both fields may contain '/'. Never infer a wire identity by splitting a display value.
export function nativeModel(models: readonly NativeModel[], value: string) {
  const match = models.find(m => modelValue(m) === value);
  if (match && models.some(m => m.provider !== match.provider && modelValue(m) === value)) return;
  return match;
}

export function resolveModelSelection(current: NativeModel | undefined, available: readonly NativeModel[],
  { inheritedModel, requestedModel }: ModelSelectionInput): ModelSelection | undefined {
  // Saved preferences are qualified menu values, never local IDs. Only a request
  // made after pinning the provider may use a bare (possibly slash-containing) ID.
  const provider = inheritedModel === undefined ? current?.provider : nativeModel(available, inheritedModel)?.provider;
  if (!provider) return;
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

/** No resolver means an unscoped backend. A resolver returning undefined denies selection. */
export function backendModelResolver(client: AgentBackend): AgentBackend["resolveModelSelection"] {
  if (client.resolveModelSelection) return client.resolveModelSelection.bind(client);
  if (!client.getModelSnapshot && client.capabilities.kind !== "pi") return;
  // v2.4 headless clients expose the native pair but not the resolver. Never
  // downgrade a missing or unreadable snapshot to an unrestricted option menu.
  return (sessionId, input) => {
    try {
      const snapshot = client.getModelSnapshot?.(sessionId);
      if (!snapshot || !Array.isArray(snapshot.available)) return;
      const valid = (m: NativeModel) => typeof m.provider === "string" && !!m.provider.trim() && typeof m.id === "string" && !!m.id.trim();
      if ((snapshot.current && !valid(snapshot.current)) || !snapshot.available.every(valid)) return;
      return resolveModelSelection(snapshot.current, snapshot.available, input);
    } catch { return undefined; }
  };
}
