import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2RunStopReason,
} from "@t3tools/contracts";

const NON_QUOTA_TRANSIENT_PATTERN =
  /runaway[\s_-]*loop[\s_-]*breaker|exhausted your capacity|no capacity available|capacity exhausted/i;
const QUOTA_ERROR_PATTERN =
  /quota|resource_exhausted|usage[\s_-]*limit|rate[\s_-]*limit|too many requests|429/i;
const TIMEOUT_ERROR_PATTERN = /timeout|timed?\s*out|deadline exceeded/i;
const TASK_CANCEL_PATTERN =
  /task[\s_-]*cancel(?:led)?|cancel(?:led)?\s+delegated|delegated\s+task\s+cancel/i;
const AGENT_STOP_PATTERN = /^stopped by an agent\b|^rails closed (?:lane|this lane)\b/i;
const SERVER_RESTART_PATTERN = /server[\s_-]*restart|restarted|shut\s*down|shutdown/i;
const STEER_REPLACE_PATTERN = /replacing unaccepted|replaced a run|apply \/goal|steer/i;
const WORKSPACE_PREP_PATTERN = /workspace[\s_-]*prep/i;
const PROVIDER_INTERRUPT_PATTERN = /provider[\s_-]*interrupt/i;
const ARCHIVE_PATTERN = /archive/i;
const DELETE_PATTERN = /delete/i;

function isNonQuotaTransientText(text: string | undefined): boolean {
  return text !== undefined && NON_QUOTA_TRANSIENT_PATTERN.test(text);
}

export function isQuotaErrorText(text: string | undefined): boolean {
  return text !== undefined && !isNonQuotaTransientText(text) && QUOTA_ERROR_PATTERN.test(text);
}

function isQuotaFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "message"> | undefined,
): boolean {
  if (failure === undefined) return false;
  if (
    isNonQuotaTransientText(failure.message) ||
    isNonQuotaTransientText(failure.code ?? undefined)
  ) {
    return false;
  }
  return (
    failure.class === "usage_limit" ||
    isQuotaErrorText(failure.message) ||
    isQuotaErrorText(failure.code ?? undefined)
  );
}

export function classifyInterruptStopReason(
  reason: string | undefined,
  fallback: "user_cancel" | "provider_interrupt" = "user_cancel",
): OrchestrationV2RunStopReason {
  if (reason === undefined || reason.trim().length === 0) return fallback;
  if (TASK_CANCEL_PATTERN.test(reason)) return "task_cancel";
  if (TIMEOUT_ERROR_PATTERN.test(reason)) return "timeout";
  if (isQuotaErrorText(reason)) return "quota_exceeded";
  if (SERVER_RESTART_PATTERN.test(reason)) return "server_restart";
  if (STEER_REPLACE_PATTERN.test(reason)) return "steer_replace";
  if (WORKSPACE_PREP_PATTERN.test(reason)) return "workspace_preparation_failed";
  if (ARCHIVE_PATTERN.test(reason)) return "thread_archived";
  if (DELETE_PATTERN.test(reason)) return "thread_deleted";
  if (PROVIDER_INTERRUPT_PATTERN.test(reason)) return "provider_interrupt";
  if (AGENT_STOP_PATTERN.test(reason)) return "task_cancel";
  if (/user|stop/i.test(reason)) return "user_cancel";
  return fallback;
}

export function classifyFailureStopReason(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "message"> | undefined,
): OrchestrationV2RunStopReason {
  if (failure === undefined) return "provider_error";
  if (failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) {
    return "workspace_preparation_failed";
  }
  if (isQuotaFailure(failure)) return "quota_exceeded";
  if (
    TIMEOUT_ERROR_PATTERN.test(failure.message) ||
    TIMEOUT_ERROR_PATTERN.test(failure.code ?? "")
  ) {
    return "timeout";
  }
  return "provider_error";
}
