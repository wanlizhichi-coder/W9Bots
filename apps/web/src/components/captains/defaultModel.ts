import type { ModelSelection, ProjectId, ServerSettings } from "@t3tools/contracts";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";

import type { ProviderInstanceEntry } from "../../providerInstances";

const DISALLOWED_BOT_MODEL_NAMES = new Set([
  "claude-fable-5-2",
  "claude-fable-5.2",
  "fable-5-2",
  "fable-5.2",
  "fable",
]);

/** Blocks `fable 5.2` and all known aliases/provider-prefixed/spacing variants (global W9 redline). */
export function isDisallowedBotModel(model: string | null | undefined): boolean {
  if (!model) return false;
  const normalized = model.trim().toLowerCase();
  const base = normalized.includes("/") ? (normalized.split("/").at(-1) ?? normalized) : normalized;
  const canonical = base.replace(/[\s_.-]+/g, "");
  return (
    DISALLOWED_BOT_MODEL_NAMES.has(normalized) ||
    DISALLOWED_BOT_MODEL_NAMES.has(base) ||
    base.startsWith("claude-fable-5-2") ||
    base.startsWith("claude-fable-5.2") ||
    canonical === "fable" ||
    canonical.includes("fable52")
  );
}

/** The project's saved model, then the saved default, then any allowed model that can run. */
export function captainDefaultModel(
  settings: ServerSettings,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
  entries: readonly ProviderInstanceEntry[],
): ModelSelection | null {
  const available = entries.filter(
    (entry) =>
      entry.enabled &&
      entry.installed &&
      entry.isAvailable &&
      entry.snapshot.auth.status !== "unauthenticated",
  );
  const configured = resolveProjectSettings(settings, project?.id ?? null, project).settings
    .defaultModelSelection;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (
      selection &&
      !isDisallowedBotModel(selection.model) &&
      available.some(
        (entry) =>
          entry.instanceId === selection.instanceId &&
          entry.models.find((model) => model.slug === selection.model)?.isLegacy !== true,
      )
    )
      return selection;
  }
  const models = available.flatMap((entry) =>
    entry.models
      .filter((model) => !model.isLegacy && !isDisallowedBotModel(model.slug))
      .map((model) => ({ instanceId: entry.instanceId, model })),
  );
  const fallback = models.find(({ model }) => model.isDefault) ?? models[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}
