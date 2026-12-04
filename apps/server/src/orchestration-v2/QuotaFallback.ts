import {
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

const DEFAULT_CODEX_QUOTA_FALLBACK_MODEL = "sol-latest";

export const QUOTA_FALLBACK_MESSAGE_PREFIX = "quota-fallback:";

export function isQuotaFallbackMessageId(messageId: string): boolean {
  return messageId.startsWith(QUOTA_FALLBACK_MESSAGE_PREFIX);
}

export function resolveQuotaFallbackModelSelection(
  settings: ServerSettings,
  projectId: ProjectId,
  failedSelection: ModelSelection,
): ModelSelection | null {
  const configured = settings.fallbackModelSelection;
  if (
    configured !== null &&
    !modelSelectionsEqual(configured, failedSelection) &&
    resolveProjectProviderInstanceEnabled(settings, projectId, configured.instanceId)
  ) {
    return configured;
  }

  const failedInstance = settings.providerInstances[failedSelection.instanceId];
  const isAntigravity =
    failedInstance?.driver === "antigravity" || failedSelection.instanceId === "antigravity";
  if (!isAntigravity) return null;

  const codexEntry = Object.entries(settings.providerInstances).find(
    ([instanceId, entry]) =>
      entry.driver === "codex" &&
      instanceId !== failedSelection.instanceId &&
      resolveProjectProviderInstanceEnabled(
        settings,
        projectId,
        ProviderInstanceId.make(instanceId),
      ),
  );
  if (codexEntry === undefined) return null;

  const fallback: ModelSelection = {
    instanceId: ProviderInstanceId.make(codexEntry[0]),
    model: DEFAULT_CODEX_QUOTA_FALLBACK_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  return modelSelectionsEqual(fallback, failedSelection) ? null : fallback;
}
