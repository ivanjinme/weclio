import { ProfileError } from "../../profiles.js";
import {
  PROVIDER_ID_RE, BPA_SUFFIX_RE, BPA_PLUGIN_ID, BPA_PREFIX, BRAIN_PLUGIN_ID, RESERVED_PROVIDER_IDS,
  isWandaExecutable, type ProxyMode, paseoBackends, type ProviderMode, isHookMode, providerMode, sameBackend, type ParsedPaseoArgs,
  type PaseoBotStatusItem, type PaseoPlanChange, isPlainObject, type BotMetadata,
} from "./model.js";
import { detectAgyEntryMode, inspectBrainBinding, type ManagedProviderRecord, type validateAndExtractObjects } from "./detect.js";

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function profileSlug(profileName: string): string {
  const raw = profileName === "default" ? "wanda" : profileName;
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "wanda";
}

function defaultLabel(profileName: string): string {
  const base = profileName === "default" ? "Wanda" : profileName.charAt(0).toUpperCase() + profileName.slice(1);
  return `${base} · 共享大脑`;
}

function expectedProviderIdFor(profileName: string, mode: ProviderMode): string {
  const slug = profileSlug(profileName);
  if (mode === "plugin") return `${BPA_PREFIX}${slug}`;
  return profileName === "default" ? "wanda" : `wanda-${slug}`;
}

function validateTargetProviderId(id: string, mode: ProviderMode): void {
  if (!PROVIDER_ID_RE.test(id)) {
    throw new ProfileError(`Invalid Paseo provider ID "${id}". Use lowercase letters, digits, and hyphens starting with a letter.`);
  }
  if (RESERVED_PROVIDER_IDS.has(id)) {
    throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${id}".`);
  }
  if (mode === "plugin") {
    if (!id.startsWith(BPA_PREFIX)) {
      throw new ProfileError(`Plugin-mode agy provider IDs must start with "${BPA_PREFIX}" (received "${id}").`);
    }
    const suffix = id.slice(BPA_PREFIX.length);
    if (!BPA_SUFFIX_RE.test(suffix)) {
      throw new ProfileError(`Plugin-mode agy provider ID suffix "${suffix}" must start with a letter or digit.`);
    }
  } else if (id.startsWith(BPA_PREFIX)) {
    throw new ProfileError(`Provider ID "${id}" uses the "${BPA_PREFIX}" prefix reserved for better-paseo-antigravity plugin mode.`);
  }
}

interface MatchedBotProvider {
  providerId: string;
  mode: ProviderMode;
  ownedByWanda: boolean;
}

function findExistingBotProviders(
  profileName: string,
  paseoProviders: Record<string, unknown>,
  brainProviders: Record<string, unknown>,
  managedProviders: Record<string, ManagedProviderRecord>,
  agyProfiles: ReadonlyMap<string, string>,
  canonicalPaseoHome: string,
): MatchedBotProvider[] {
  const matches: MatchedBotProvider[] = [];
  for (const [id, rawEntry] of Object.entries(paseoProviders)) {
    if (RESERVED_PROVIDER_IDS.has(id) || !isPlainObject(rawEntry)) continue;
    const managed = managedProviders[id];
    const agyProfile = agyProfiles.get(id);
    const agyMode = detectAgyEntryMode(id, rawEntry);
    if (agyProfile === profileName && agyMode) {
      matches.push({
        providerId: id,
        mode: agyMode,
        ownedByWanda: managed?.profile === profileName && managed.mode === agyMode && managed.paseoHome === canonicalPaseoHome,
      });
      continue;
    }
    if (isHookMode(rawEntry.extends)) {
      const binding = inspectBrainBinding(brainProviders, id);
      if (binding.kind === "profile" && binding.profile === profileName) {
        matches.push({
          providerId: id,
          mode: rawEntry.extends,
          ownedByWanda: managed?.profile === profileName && managed.mode === rawEntry.extends && managed.paseoHome === canonicalPaseoHome,
        });
      }
    }
  }
  return matches.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

function buildAgyCommand(wandaBinary: string, profileName: string): string[] {
  // Always pass explicit -p <profile> (including "default") to prevent ambient selector drift.
  return [wandaBinary, "-p", profileName, "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
}


interface PlanInput {
  args: ParsedPaseoArgs;
  bots: readonly BotMetadata[];
  agyProfiles: ReadonlyMap<string, string>;
  documents: ReturnType<typeof validateAndExtractObjects> & { brainMap: Record<string, unknown> };
  canonicalPaseoHome: string;
  wandaBinary: string;
  configPath: string;
  providersMapPath: string;
  bpaPluginEnabled: boolean;
  brainPluginEnabled: boolean;
}

/** No filesystem, environment or process access. Preserve aliases within the cloned JSON graph. */
export function planPaseo(input: PlanInput) {
  const agyProfiles = new Map(input.agyProfiles);
  const { args, bots, canonicalPaseoHome, wandaBinary, configPath, providersMapPath,
    bpaPluginEnabled, brainPluginEnabled } = input;
  const { agents, paseoProviders, brainProviders, managedProviders, brainMap } = structuredClone(input.documents);
  const warnings: string[] = [], nextSteps: string[] = [];
  const proxyModeForSync: ProxyMode =
    args.mode === "plugin" ? "plugin"
    : args.mode === "acp" ? "acp"
    : (bpaPluginEnabled ? "plugin" : "acp");

  if (args.action === "status") {
    const items: PaseoBotStatusItem[] = bots.map((bot) => {
      const expectedMode = providerMode(bot.backend, bpaPluginEnabled ? "plugin" : "acp");
      const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, agyProfiles, canonicalPaseoHome);
      const preferred = existing.find((e) => sameBackend(e.mode, expectedMode)) ?? existing[0];
      const expectedId = preferred?.providerId ?? expectedProviderIdFor(bot.profile.name, expectedMode);

      if (!preferred) {
        return { profile: bot.profile.name, backend: bot.backend, expectedProviderId: expectedId, expectedMode, status: "unlinked", brainMapped: false };
      }
      if (!sameBackend(preferred.mode, expectedMode)) {
        return {
          profile: bot.profile.name,
          backend: bot.backend,
          expectedProviderId: expectedProviderIdFor(bot.profile.name, expectedMode),
          expectedMode,
          configuredProviderId: preferred.providerId,
          configuredMode: preferred.mode,
          status: "backend_mismatch",
          brainMapped: inspectBrainBinding(brainProviders, preferred.providerId).kind === "profile",
          note: `Configured as ${preferred.mode}, but bot backend is ${bot.backend}.`,
        };
      }

      let status: PaseoBotStatusItem["status"] = "synced";
      let note: string | undefined;
      const entry = paseoProviders[preferred.providerId] as Record<string, unknown>;
      if (entry.enabled === false) {
        status = "drift";
        note = "Provider is disabled (enabled: false) in Paseo config.";
      } else if (!isHookMode(expectedMode)) {
        if (!sameJsonValue(entry.command, buildAgyCommand(wandaBinary, bot.profile.name))) {
          status = "drift";
          note = "Launch command differs from current wanda binary/flags.";
        } else if (preferred.mode === "plugin" && !bpaPluginEnabled) {
          status = "drift";
          note = "better-paseo-antigravity plugin is not enabled in Paseo.";
        }
      } else if (!brainPluginEnabled) {
        status = "drift";
        note = "paseo-wanda-brain plugin is not enabled in Paseo.";
      }

      const brainState = inspectBrainBinding(brainProviders, preferred.providerId);
      return {
        profile: bot.profile.name,
        backend: bot.backend,
        expectedProviderId: expectedId,
        expectedMode: preferred.mode,
        configuredProviderId: preferred.providerId,
        configuredMode: preferred.mode,
        status,
        brainMapped: isHookMode(expectedMode) ? brainState.kind === "profile" && brainState.profile === bot.profile.name : undefined,
        ...(note ? { note } : {}),
      };
    });

    if (!brainPluginEnabled) {
      const hooks = new Set(items.map(i => i.backend).filter(isHookMode));
      for (const kind of hooks) {
        nextSteps.push(`Install and enable ${BRAIN_PLUGIN_ID} in Paseo so ${paseoBackends[kind].name} bots receive shared-brain hooks.`);
      }
    }
    return { kind: "status" as const, items, nextSteps };
  }

  const changes: PaseoPlanChange[] = [];
  let paseoConfigDirty = false;
  let brainMapDirty = false;
  let bpaSlotStructureChanged = false;
  let needsBrainPlugin = false;

  if (args.action === "sync") {
    if (args.mode === "plugin" && !bpaPluginEnabled) {
      warnings.push(`[WARN] ${BPA_PLUGIN_ID} is not enabled in ${configPath}; plugin-mode slots require >= 0.12.0.`);
    }

    for (const bot of bots) {
      const targetMode = providerMode(bot.backend, proxyModeForSync);
      if (isHookMode(targetMode)) needsBrainPlugin = true;

      const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, agyProfiles, canonicalPaseoHome);
      const existingSameMode = existing.find((e) => e.mode === targetMode);
      for (const other of existing.filter((e) => e.mode !== targetMode)) {
        warnings.push(
          `[WARN] Bot "${bot.profile.name}" also has an existing ${other.mode} provider "${other.providerId}" in Paseo; kept untouched to preserve old sessions.`,
        );
      }

      const targetId = args.providerId ?? existingSameMode?.providerId ?? expectedProviderIdFor(bot.profile.name, targetMode);
      validateTargetProviderId(targetId, targetMode);

      const brainInspect = inspectBrainBinding(brainProviders, targetId);
      const managedOwner = managedProviders[targetId];
      if (managedOwner && managedOwner.profile !== bot.profile.name) {
        throw new ProfileError(`Refusing to overwrite provider "${targetId}" already managed for bot "${managedOwner.profile}".`);
      }

      if (!isHookMode(targetMode)) {
        if (brainInspect.kind !== "absent") {
          throw new ProfileError(
            `Refusing to sync agy provider "${targetId}" because "${targetId}" already has a mapping in ${providersMapPath}. Remove the conflicting mapping or choose another --provider-id.`,
          );
        }
      } else if (brainInspect.kind === "external_or_invalid") {
        throw new ProfileError(
          `Refusing to overwrite independent envFile or unrecognized mapping for "${targetId}" in ${providersMapPath}.`,
        );
      } else if (brainInspect.kind === "profile" && brainInspect.profile !== bot.profile.name) {
        throw new ProfileError(
          `Refusing to overwrite existing ${providersMapPath} binding "${targetId}" owned by bot "${brainInspect.profile}".`,
        );
      }

      const currentEntry = isPlainObject(paseoProviders[targetId]) ? paseoProviders[targetId] : undefined;
      if (currentEntry) {
        const ownedByThisBot = isHookMode(targetMode)
          ? currentEntry.extends === targetMode && brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name
          : detectAgyEntryMode(targetId, currentEntry) === targetMode && agyProfiles.get(targetId) === bot.profile.name;
        if (!ownedByThisBot) {
          throw new ProfileError(
            `Refusing to overwrite existing non-Wanda or differently bound Paseo provider "${targetId}". Choose another --provider-id or remove it manually first.`,
          );
        }
      }

      const label = args.label ?? (typeof currentEntry?.label === "string" && currentEntry.label.trim() ? currentEntry.label : defaultLabel(bot.profile.name));
      let nextEntry: Record<string, unknown>;
      let botBrainChanged = false;

      if (isHookMode(targetMode)) {
        const models = paseoBackends[targetMode].models(currentEntry, paseoProviders, bot);
        nextEntry = { ...(currentEntry ?? {}), extends: targetMode, label, ...(models ? { models } : {}) };
        const currentBinding = isPlainObject(brainProviders[targetId]) ? brainProviders[targetId] : undefined;
        const nextBinding: Record<string, unknown> = {
          ...(currentBinding ?? {}),
          profile: bot.profile.name,
          archiveHistory: currentBinding && typeof currentBinding.archiveHistory === "boolean"
            ? currentBinding.archiveHistory
            : bot.historyArchiveEnabled,
        };
        if (typeof brainMap.wandaBinary !== "string" || !brainMap.wandaBinary.trim()) {
          brainMap.wandaBinary = wandaBinary;
          brainMapDirty = true;
          botBrainChanged = true;
        }
        if (!sameJsonValue(brainProviders[targetId], nextBinding)) {
          brainProviders[targetId] = nextBinding;
          brainMapDirty = true;
          botBrainChanged = true;
        }
        if (!currentEntry && !managedProviders[targetId]) {
          managedProviders[targetId] = { profile: bot.profile.name, mode: targetMode, paseoHome: canonicalPaseoHome };
          brainMapDirty = true;
          botBrainChanged = true;
        }
      } else {
        nextEntry = {
          ...(currentEntry ?? {}),
          ...(targetMode === "acp" ? { extends: "acp" } : {}),
          label,
          command: buildAgyCommand(wandaBinary, bot.profile.name),
        };
        if (targetMode === "plugin") delete nextEntry.extends;
        if (!currentEntry && !managedProviders[targetId]) {
          managedProviders[targetId] = { profile: bot.profile.name, mode: targetMode, paseoHome: canonicalPaseoHome };
          brainMapDirty = true;
        }
      }

      const entryChanged = !currentEntry || !sameJsonValue(currentEntry, nextEntry);
      if (entryChanged) {
        if (!currentEntry && targetMode === "plugin") bpaSlotStructureChanged = true;
        paseoProviders[targetId] = nextEntry;
        // Later bots in the same diff must see the command we just planned.
        if (!isHookMode(targetMode)) {
          if (isWandaExecutable(wandaBinary)) agyProfiles.set(targetId, bot.profile.name);
          else agyProfiles.delete(targetId);
        }
        paseoConfigDirty = true;
      }

      changes.push({
        profile: bot.profile.name,
        backend: bot.backend,
        providerId: targetId,
        mode: targetMode,
        action: !currentEntry ? "create" : (entryChanged || botBrainChanged ? "update" : "unchanged"),
        label,
      });
    }
  } else {
    // unlink
    if (args.providerId && RESERVED_PROVIDER_IDS.has(args.providerId)) {
      throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${args.providerId}".`);
    }
    for (const bot of bots) {
      const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, agyProfiles, canonicalPaseoHome);
      const targets = args.providerId ? existing.filter((e) => e.providerId === args.providerId) : existing;

      // Also clean up orphaned mappings/ownership left behind if an earlier unlink removed config.json
      // before paseo-providers.json finished writing (ensures retry convergence).
      const handledIds = new Set(targets.map((t) => t.providerId));
      const orphanIds = new Set<string>();
      for (const id of Object.keys(brainProviders)) {
        if (handledIds.has(id) || id in paseoProviders || RESERVED_PROVIDER_IDS.has(id)) continue;
        if (args.providerId && id !== args.providerId) continue;
        if (managedProviders[id]?.paseoHome && managedProviders[id]!.paseoHome !== canonicalPaseoHome) continue;
        const binding = inspectBrainBinding(brainProviders, id);
        if (binding.kind === "profile" && binding.profile === bot.profile.name) orphanIds.add(id);
      }
      for (const [id, managed] of Object.entries(managedProviders)) {
        if (handledIds.has(id) || id in paseoProviders || RESERVED_PROVIDER_IDS.has(id)) continue;
        if (args.providerId && id !== args.providerId) continue;
        if (managed.profile === bot.profile.name && (!managed.paseoHome || managed.paseoHome === canonicalPaseoHome)) {
          orphanIds.add(id);
        }
      }

      if (targets.length === 0 && orphanIds.size === 0) {
        if (args.providerId && args.providerId in paseoProviders) {
          throw new ProfileError(`Provider "${args.providerId}" is not managed for bot "${bot.profile.name}"; refusing to remove.`);
        }
        const mode = providerMode(bot.backend, proxyModeForSync);
        changes.push({
          profile: bot.profile.name,
          backend: bot.backend,
          providerId: args.providerId ?? expectedProviderIdFor(bot.profile.name, mode),
          mode,
          action: "skip",
          reason: "not_configured",
        });
        continue;
      }

      for (const target of targets) {
        if (RESERVED_PROVIDER_IDS.has(target.providerId)) {
          throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${target.providerId}".`);
        }
        if (target.ownedByWanda && target.providerId in paseoProviders) {
          delete paseoProviders[target.providerId];
          paseoConfigDirty = true;
          if (target.mode === "plugin") bpaSlotStructureChanged = true;
        }
        let unmappedBrain = false;
        const brainInspect = inspectBrainBinding(brainProviders, target.providerId);
        if (brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name) {
          delete brainProviders[target.providerId];
          brainMapDirty = true;
          unmappedBrain = true;
        }
        const managedRec = managedProviders[target.providerId];
        if (managedRec?.profile === bot.profile.name && (!managedRec.paseoHome || managedRec.paseoHome === canonicalPaseoHome)) {
          delete managedProviders[target.providerId];
          brainMapDirty = true;
        }
        changes.push({
          profile: bot.profile.name,
          backend: bot.backend,
          providerId: target.providerId,
          mode: target.mode,
          action: target.ownedByWanda ? "remove" : (unmappedBrain ? "unmap" : "skip"),
          ...(target.ownedByWanda ? {} : { reason: "manual_paseo_provider_preserved" }),
        });
      }

      for (const orphanId of [...orphanIds].sort()) {
        const managedRec = managedProviders[orphanId];
        const brainInspect = inspectBrainBinding(brainProviders, orphanId);
        if (brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name) {
          delete brainProviders[orphanId];
          brainMapDirty = true;
        }
        if (managedRec?.profile === bot.profile.name && (!managedRec.paseoHome || managedRec.paseoHome === canonicalPaseoHome)) {
          delete managedProviders[orphanId];
          brainMapDirty = true;
        }
        changes.push({
          profile: bot.profile.name,
          backend: bot.backend,
          providerId: orphanId,
          // Legacy mappings without ownership metadata predate other hook providers.
          mode: managedRec?.mode ?? "pi",
          action: "unmap",
          reason: "orphan_mapping_cleaned",
        });
      }
    }
  }

  return { kind: "changes" as const, warnings, changes, paseoConfigDirty, brainMapDirty, bpaSlotStructureChanged,
    needsBrainPlugin, agents, paseoProviders, brainMap, brainProviders, managedProviders };
}
