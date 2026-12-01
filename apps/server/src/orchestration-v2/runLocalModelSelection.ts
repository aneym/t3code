export const RUN_LOCAL_MODEL_MESSAGE_PREFIX = "quota-fallback:";

/** A one-off turn on a chosen model; the thread keeps its stored model. */
export const ONE_OFF_MODEL_MESSAGE_PREFIX = "model-once:";

export const keepsThreadModelSelection = (messageId: string) =>
  messageId.startsWith(RUN_LOCAL_MODEL_MESSAGE_PREFIX) ||
  messageId.startsWith(ONE_OFF_MODEL_MESSAGE_PREFIX);

export const fallbackMessageId = (runId: string) => `${RUN_LOCAL_MODEL_MESSAGE_PREFIX}${runId}`;
