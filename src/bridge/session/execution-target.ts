import { isAgentBackendKind, type AgentBackendKind, type BackendCapabilities } from "../../backend/types.js";
import type { PermissionPolicy } from "../../backend/permission-policy.js";

export interface ExecutionSelection {
  backend?: AgentBackendKind;
  provider?: string;
  model?: string;
  effort?: string;
}
export type ExecutionMode = "full" | "auto" | "accept-edits" | "default" | "plan";
export type ExecutionIdentity = Readonly<{ backend: AgentBackendKind; provider?: string; model?: string }>;
export type ExecutionTarget = ExecutionIdentity & Readonly<{
  effort?: string; explicitModel: boolean; explicitEffort: boolean;
  approvalMode?: string; approvedFull: boolean; autoApprovePermissions: boolean; permissionPolicy: PermissionPolicy;
}>;
export class TargetError extends Error {
  constructor(readonly kind: "unsupported_model" | "unsupported_effort" | "provider_unavailable" | "backend_unavailable" | "backend_version_check_failed") { super(kind); }
}

export function isPiProvider(provider?: string): provider is string {
  return typeof provider === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(provider);
}

// Parse Wanda configuration only, never a display value returned by a client.
export function piModelProvider(model?: string): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/"), prefix = model.slice(0, slash);
  return slash > 0 && isPiProvider(prefix) && model.slice(slash + 1).trim() ? prefix : undefined;
}

// A provider is an execution identity, never a credential or arbitrary env override.
// Pi selects it through its native provider/model option, not a separate RPC.
export function resolveExecutionIdentity(input: ExecutionSelection, fallback: AgentBackendKind): ExecutionIdentity {
  const backend = input.backend ?? fallback;
  if (!isAgentBackendKind(backend)) throw new TargetError("backend_unavailable");
  let { model, provider } = input;
  if (model !== undefined && (!model.trim() || model.length > 120)) throw new TargetError("unsupported_model");
  if (input.effort !== undefined && (!input.effort.trim() || input.effort.length > 64)) throw new TargetError("unsupported_effort");
  if (backend === "pi") {
    if (model?.includes("/")) {
      const prefix = model.slice(0, model.indexOf("/"));
      if (provider !== undefined && provider !== prefix) throw new TargetError("provider_unavailable");
      provider = prefix;
    } else if (provider && model) model = `${provider}/${model}`;
    if (model !== undefined && (model.length > 120 || !provider || !model.slice(provider.length + 1).trim())) throw new TargetError("unsupported_model");
    if (provider !== undefined && (!model || !isPiProvider(provider))) throw new TargetError("provider_unavailable");
  } else if (provider !== undefined && provider !== "subscription" && !(backend === "agy" && provider === "gemini_api")) {
    throw new TargetError("provider_unavailable");
  }
  return Object.freeze({ backend, provider: backend === "pi" ? provider : provider ?? "subscription", model });
}

export function resolveExecutionTarget(identity: ExecutionIdentity, caps: Readonly<BackendCapabilities>,
  input: ExecutionSelection & { mode?: ExecutionMode; approvedFull?: boolean; backendDefaults?: { effort?: string } }, permissionPolicy: PermissionPolicy,
  side?: { model?: string; effort?: string }): ExecutionTarget {
  if (caps.kind !== identity.backend) throw new TargetError("backend_unavailable");
  const guarded = !side && caps.requiresApprovedFull;
  const approvedFull = !side && input.mode === "full" && (!guarded || input.approvedFull === true);
  const approvalMode = approvedFull ? "auto" : guarded ? "plan" : input.mode;
  const model = identity.model ?? side?.model;
  const provider = caps.kind === "pi" && model?.includes("/") ? model.slice(0, model.indexOf("/")) : identity.provider;
  // An explicit constraint is mandatory. A reviewed default is replayed when
  // supported by the final model; absence of either leaves the native default.
  const effort = input.effort ?? (side ? side.effort : input.backendDefaults?.effort);
  return Object.freeze({ ...identity, provider, model, effort,
    explicitModel: input.model !== undefined, explicitEffort: input.effort !== undefined,
    permissionPolicy, approvalMode, approvedFull,
    autoApprovePermissions: approvedFull || (!side && !guarded && caps.autoApproveIsolatedAutoMode && approvalMode === "auto") });
}
