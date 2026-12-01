export const RUN_LOCAL_MODEL_MESSAGE_PREFIX = "quota-fallback:";

/** A one-off turn on a chosen model; the thread keeps its stored model. */
export const ONE_OFF_MODEL_MESSAGE_PREFIX = "model-once:";

export const keepsThreadModelSelection = (messageId: string) =>
  messageId.startsWith(RUN_LOCAL_MODEL_MESSAGE_PREFIX) ||
  messageId.startsWith(ONE_OFF_MODEL_MESSAGE_PREFIX);

export const fallbackMessageId = (runId: string) => `${RUN_LOCAL_MODEL_MESSAGE_PREFIX}${runId}`;

/** The run a quota fallback resend replays, from the resend's message id. */
export const fallbackSourceRunId = (messageId: string) =>
  messageId.startsWith(RUN_LOCAL_MODEL_MESSAGE_PREFIX)
    ? messageId.slice(RUN_LOCAL_MODEL_MESSAGE_PREFIX.length)
    : undefined;

export const QUOTA_EXHAUSTED_MESSAGE_PREFIX = "quota-exhausted:";

export const exhaustedMessageId = (runId: string) => `${QUOTA_EXHAUSTED_MESSAGE_PREFIX}${runId}`;
