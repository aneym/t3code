import type {
  EnvironmentId,
  NodeId,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
  OrchestratorMcpFailure,
  PeerLink,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

/** A task's thread there that ended without a reply. */
export const NO_REMOTE_REPLY = "(The thread in the linked environment ended without a reply.)";

/**
 * How this environment reaches a task's thread there: as the parent
 * thread, under one namespace per parent, so a stop sent again after a
 * restart or a dropped route is recorded there once.
 */
export const remoteFollowScope = (
  hereId: EnvironmentId,
  parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
  remote: OrchestrationV2RemoteTaskChild,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: hereId,
  requestNamespace: `remote-task:${parent.threadId}`,
  thread: {
    threadId: parent.threadId,
    providerSessionId: `remote-task:${remote.threadId}`,
    providerInstanceId: parent.providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

export const hasSharedRemoteThread = (
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  taskId: NodeId,
  remote: OrchestrationV2RemoteTaskChild,
) => {
  const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
  return subagents.some(
    (other) =>
      other.id !== taskId &&
      other.remoteChild?.environmentId === remote.environmentId &&
      other.remoteChild.threadId === remote.threadId &&
      (recordedAt === null ||
        other.completedAt === null ||
        DateTime.isGreaterThan(other.completedAt, recordedAt)),
  );
};

/** How long one follow of a remote task waits on its thread there before checking again. */
export const FOLLOW_WAIT_MS = 10 * 60 * 1_000;

/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);

/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

const DEFAULT_FOLLOW_UNREACHABLE_TTL = Duration.minutes(30);

export const FollowUnreachableTtl = Context.Reference<Duration.Duration>(
  "t3/peer/RemoteDelegation/FollowUnreachableTtl",
  { defaultValue: () => DEFAULT_FOLLOW_UNREACHABLE_TTL },
);

export const remoteFollowTargetKey = (
  parentThreadId: ThreadId,
  environmentId: EnvironmentId,
  targetThreadId: ThreadId,
) => `${parentThreadId}\0${environmentId}\0${targetThreadId}`;

/** The other side refused because the thread there runs above this caller's modes. */
export const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
export const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "thread_deleted" ||
  error.code === "run_not_found";

export const isUnreachableError = (error: OrchestratorMcpFailure) =>
  error.code === "orchestration_error";

const formatTtl = (ttl: Duration.Duration) => {
  const totalSeconds = Math.max(1, Math.round(Duration.toMillis(ttl) / 1_000));
  if (totalSeconds % 60 === 0) {
    const minutes = totalSeconds / 60;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${totalSeconds} ${totalSeconds === 1 ? "second" : "seconds"}`;
};

export const unreachableExpiryMessage = (input: {
  readonly label: string;
  readonly error: OrchestratorMcpFailure;
  readonly ttl: Duration.Duration;
  readonly nowMs: number;
  readonly lastHealthyMs: number | undefined;
  readonly link: Pick<PeerLink, "lastReachedAt" | "linkedAt"> | undefined;
  readonly taskStartedAt: DateTime.Utc | null | undefined;
}): string | undefined => {
  const ttlMs = Duration.toMillis(input.ttl);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    return `${input.label} is unreachable: ${input.error.message}`;
  }
  const anchors = [
    input.lastHealthyMs,
    input.link?.lastReachedAt == null
      ? undefined
      : DateTime.toEpochMillis(input.link.lastReachedAt),
    input.link === undefined ? undefined : DateTime.toEpochMillis(input.link.linkedAt),
    input.taskStartedAt == null ? undefined : DateTime.toEpochMillis(input.taskStartedAt),
  ].filter((value): value is number => value !== undefined && Number.isFinite(value));
  if (anchors.length === 0) return undefined;
  const lastContactMs = Math.max(...anchors);
  if (input.nowMs - lastContactMs < ttlMs) return undefined;
  return `${input.label} has been unreachable for more than ${formatTtl(input.ttl)}: ${input.error.message}`;
};

export const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

export const terminalStatus = (
  status: string,
): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";
