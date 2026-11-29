// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import { poolFailureDetail } from "../poolExhaustion.ts";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
const API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+)/s;
// Gateway / Cortex error rendering, e.g. `INVALID_ARGUMENT (code 400): <message>`.
const STATUS_CODE_ERROR = /\b([A-Z][A-Z0-9_]+)\s*\(code\s+(\d{3})\):\s*([^\r\n\x00-\x1f]+)/;
const EXECUTOR_ERROR = /\bagent executor error:\s*([^\r\n\x00-\x1f]+)/;
const MAX_SURFACED_ERROR_CHARS = 500;
const GENERIC_HARNESS_ERROR = "Agent execution terminated due to error.";
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)/;
const RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly payload: Uint8Array | null;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

const lastStepAfter =
  (index: number) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const row = database
      .prepare(
        `SELECT step_type AS type, substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    return { type: row.type, payload: row.payload instanceof Uint8Array ? row.payload : null };
  };

function resetAtFrom(text: string, now: DateTime.Utc): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1];
  if (delay === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

interface ProtobufField {
  readonly fieldNumber: number;
  readonly wireType: number;
  readonly bytes: Uint8Array | null;
}

function decodeProtobufFields(bytes: Uint8Array): ReadonlyArray<ProtobufField> | undefined {
  const fields: Array<ProtobufField> = [];
  let offset = 0;
  const readVarint = (): number | undefined => {
    let value = 0;
    let shift = 0;
    while (offset < bytes.length && shift <= 49) {
      const byte = bytes[offset++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
    return undefined;
  };
  while (offset < bytes.length) {
    const tag = readVarint();
    if (tag === undefined || tag <= 0) return undefined;
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNumber <= 0) return undefined;
    if (wireType === 0) {
      if (readVarint() === undefined) return undefined;
      fields.push({ fieldNumber, wireType, bytes: null });
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) return undefined;
      offset += 8;
      fields.push({ fieldNumber, wireType, bytes: null });
    } else if (wireType === 2) {
      const length = readVarint();
      if (length === undefined) return undefined;
      if (offset + length > bytes.length) {
        fields.push({ fieldNumber, wireType, bytes: bytes.subarray(offset) });
        break;
      }
      fields.push({ fieldNumber, wireType, bytes: bytes.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) return undefined;
      offset += 4;
      fields.push({ fieldNumber, wireType, bytes: null });
    } else {
      return undefined;
    }
  }
  return fields;
}

interface DecodedErrorStep {
  readonly userMessage?: string;
  readonly shortError?: string;
  readonly fullError?: string;
}

function decodeErrorStep(payload: Uint8Array | null): DecodedErrorStep | undefined {
  if (payload === null || payload.length === 0) return undefined;
  const topFields = decodeProtobufFields(payload);
  if (topFields === undefined) return undefined;
  const errorStepBytes = topFields.find((f) => f.fieldNumber === 24 && f.bytes !== null)?.bytes;
  if (errorStepBytes == null) return undefined;
  const stepFields = decodeProtobufFields(errorStepBytes);
  const detailBytes = stepFields?.find((f) => f.fieldNumber === 3 && f.bytes !== null)?.bytes;
  if (detailBytes == null) return undefined;
  const detailFields = decodeProtobufFields(detailBytes);
  if (detailFields === undefined) return undefined;
  const decoder = new TextDecoder();
  const fieldText = (num: number): string | undefined => {
    const bytes = detailFields.find((f) => f.fieldNumber === num && f.bytes !== null)?.bytes;
    if (bytes == null || bytes.length === 0) return undefined;
    const text = decoder.decode(bytes).trim();
    return text.length > 0 ? text : undefined;
  };
  const userMessage = fieldText(1);
  const shortError = fieldText(2) ?? fieldText(9);
  const fullError = fieldText(3);
  if (userMessage === undefined && shortError === undefined && fullError === undefined) {
    return undefined;
  }
  return {
    ...(userMessage !== undefined ? { userMessage } : {}),
    ...(shortError !== undefined ? { shortError } : {}),
    ...(fullError !== undefined ? { fullError } : {}),
  };
}

interface ParsedApiError {
  readonly httpStatus: string;
  readonly message: string;
  readonly status: string;
}

function parseApiError(text: string): ParsedApiError | undefined {
  const legacy = API_ERROR.exec(text);
  if (legacy !== null) {
    return {
      httpStatus: legacy[1]!,
      message: legacy[2]!.trim(),
      status: legacy[3]!,
    };
  }
  const statusCode = STATUS_CODE_ERROR.exec(text);
  if (statusCode !== null) {
    return {
      status: statusCode[1]!,
      httpStatus: statusCode[2]!,
      message: statusCode[3]!.trim(),
    };
  }
  return undefined;
}

function cleanErrorLine(raw: string): string | undefined {
  const firstLine = raw.split(/\r?\n|\(1\) attached stack trace/, 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) return undefined;
  if (firstLine.length <= MAX_SURFACED_ERROR_CHARS) return firstLine;
  return `${firstLine.slice(0, MAX_SURFACED_ERROR_CHARS - 1).trimEnd()}…`;
}

function fallbackErrorMessage(decoded: DecodedErrorStep | undefined, rawText: string): string {
  const candidates = [
    decoded?.shortError,
    decoded?.fullError,
    decoded?.userMessage && decoded.userMessage !== GENERIC_HARNESS_ERROR
      ? decoded.userMessage
      : undefined,
    EXECUTOR_ERROR.exec(rawText)?.[0],
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const cleaned = cleanErrorLine(candidate);
    if (cleaned !== undefined && cleaned !== GENERIC_HARNESS_ERROR) return cleaned;
  }
  return "Antigravity stopped this turn because of an error.";
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc,
): OrchestrationV2ProviderFailure | undefined {
  const decoded = step?.type === ERROR_STEP_TYPE ? decodeErrorStep(step.payload) : undefined;
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = decoded
    ? [decoded.shortError, decoded.fullError, decoded.userMessage].filter(Boolean).join("\n")
    : (errorText ?? "");
  const apiError = parseApiError(text);
  const pool = poolFailureDetail(
    apiError?.message ?? text.split(/\r?\n/, 1)[0] ?? "",
    apiError === undefined ? null : Number(apiError.httpStatus),
    DateTime.toEpochMillis(now),
  );
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text) || pool !== undefined) {
    return makeProviderFailure({
      class: "usage_limit",
      message: pool?.message ?? "You have reached your Antigravity quota for this period.",
      code: apiError?.status ?? "QUOTA_EXHAUSTED",
      retryable: true,
      resetAt: pool?.resetAt ?? resetAtFrom(text, now) ?? null,
    });
  }
  if (apiError === undefined) {
    return makeProviderFailure({
      class: "provider_error",
      message: fallbackErrorMessage(decoded, errorText ?? ""),
    });
  }
  const { httpStatus, message, status } = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  return makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message,
    code: status,
    retryable: rateLimited || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
  });
}

const conversationSegments = ["antigravity-acp", "conversations"];

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
) {
  const typedOnly = (result: EffectAcpSchema.PromptResponse) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  return Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const step = sameFile
      ? yield* readSteps(after.path, lastStepAfter(startIndex)).pipe(
          Effect.tapError(() =>
            Effect.logWarning("Could not read the Antigravity session log after the prompt."),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    return turnFailure(result.stopReason, step, yield* DateTime.now);
  });
});
