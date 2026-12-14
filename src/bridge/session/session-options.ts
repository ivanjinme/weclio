import { isGuardedApproval, type AcpCallOptions, type AcpConfigOption, type AgentBackend, type ModelSelection } from "../../backend/types.js";
import { backendModelResolver, confirmedSelection } from "../../backend/model-selection.js";
import type { ApprovalMode } from "../../policy/permission-policy.js";
import type { SessionRuntimes } from "./runtime.js";
import type { OptionErrorKind } from "./types.js";

type ExecutionMode = ApprovalMode | "full";
export class OptionError extends Error {
  constructor(readonly kind: OptionErrorKind) { super(kind); }
}
export interface IsolatedTaskOptions {
  id: string; name: string; prompt: string; cwd: string; chatKey?: string;
  mode: ExecutionMode; approvedFull?: boolean;
  cronModel?: string; cronEffort?: string;
  timeoutSeconds: number; heartbeat?: boolean;
  source: "scheduled" | "manual"; now?: Date; signal?: AbortSignal; maxOutputChars?: number;
  preflightContext?: string;
}

export type ModelProbe = Pick<IsolatedTaskOptions, "cwd" | "signal" | "timeoutSeconds" | "cronModel" | "mode"> & {
  inherited: NonNullable<ReturnType<typeof inheritedSessionOptions>>;
  inspect: (options: AcpConfigOption[], selection?: ModelSelection) => void;
};

// Model selection may replace the effort menu. Always inspect the latest options in this order.
export function orderedOptions(model?: string, effort?: string, mode?: string, strictModel = false, strictEffort = false) {
  return [["model", model, strictModel], ["thought_level", effort, strictEffort], ["mode", mode, false]] as const;
}

type Task = IsolatedTaskOptions | ModelProbe;
type Preferences = Pick<SessionRuntimes, "preferences" | "provider">;

/** Capture the live provider before any await. A failed live lookup is not a cold start. */
export function inheritedSessionOptions(client: AgentBackend, runtimes: Preferences, chatKey?: string, side = false) {
  const { live, savedProvider, savedModel, inheritedEffort } = runtimes.preferences(chatKey, side ? runtimes.provider() : "subscription");
  const resolve = backendModelResolver(client);
  if (live && resolve) {
    if (!live.sessionId) return;
    const selected = confirmedSelection(resolve(live.sessionId, {}), live.model);
    if (!selected) return;
    return { inheritedProvider: selected.provider, inheritedModel: selected.currentModel, liveModel: true, inheritedEffort, resolve };
  }
  return { inheritedProvider: savedProvider, inheritedModel: live?.model ?? savedModel, liveModel: !!live?.model, inheritedEffort, resolve };
}

export function planSessionOptions(options: Task, side: boolean, client: AgentBackend, runtimes: Preferences) {
  const probing = "inspect" in options;
  const inherited = probing ? options.inherited : inheritedSessionOptions(client, runtimes, options.chatKey, side);
  if (!inherited) return;
  const model = options.cronModel || (probing ? undefined : inherited.inheritedModel);
  const effort = probing ? undefined : options.cronEffort || inherited.inheritedEffort;
  const guarded = !side && isGuardedApproval(client.capabilities);

  const fullRequested = options.mode === "full" || options.mode === "auto";
  const approvedFull = !probing && !side && fullRequested && (!(guarded || options.mode === "auto") || options.approvedFull === true);
  const approvalMode = side && options.mode !== "full" ? options.mode : approvedFull ? "auto" : "plan";
  const strictModel = !!options.cronModel || (!probing && inherited.liveModel);
  return { approvedFull, approvalMode, guarded, effort, inherited, model, strictModel };
}

export async function configureSession(client: AgentBackend, session: { sessionId: string; configOptions: AcpConfigOption[] },
  options: Task, plan: NonNullable<ReturnType<typeof planSessionOptions>>, rpcOptions: AcpCallOptions, check: () => void) {
  const { sessionId } = session;
  const { model, effort, approvalMode, strictModel } = plan;
  const { resolve, inheritedModel, inheritedProvider } = plan.inherited;
  const probing = "inspect" in options;
  let configOptions = session.configOptions;
  const input = { inheritedModel, inheritedProvider, requestedModel: model };
  const selection = resolve?.(sessionId, input);
  if (resolve && !selection) throw new OptionError("provider_unavailable");
  const selected = selection?.selectedModel ?? model;
  // Model changes may replace the effort menu. Check the updated options after each RPC.
  for (const [id, value, strict] of orderedOptions(selected, effort, probing ? undefined : approvalMode, strictModel, !probing && !!options.cronEffort)) {
    if (!value) continue;
    const option = configOptions.find(o => o.id === id);
    const scoped = id === "model" ? selection : undefined;
    const available = scoped ? scoped.models.has(value) : option?.options.some(o => o.value === value);
    if ((scoped?.currentModel ?? option?.currentValue) === value && (!scoped || scoped.sameProvider)) continue;
    if (!available) {
      if (strict) throw new OptionError(id === "model" ? "unsupported_model" : "unsupported_effort");
      continue;
    }
    configOptions = await client.setConfigOption(sessionId, id, value, rpcOptions); check();
  }
  const final = (id: string) => configOptions.find(o => o.id === id)?.currentValue;
  if (!probing && final("mode") !== approvalMode) throw new Error("approval_mode_unavailable");
  const observed = resolve?.(sessionId, input);
  if (selection && (!observed || observed.provider !== selection.provider || (!probing || selected) && !observed.sameProvider))
    throw new OptionError("provider_unavailable");
  if (strictModel && (observed?.currentModel ?? final("model")) !== selected)
    throw new OptionError("unsupported_model");
  if (probing) {
    options.inspect(configOptions, observed);
    return;
  }
  if (options.cronEffort && final("thought_level") !== effort) throw new OptionError("unsupported_effort");
}
