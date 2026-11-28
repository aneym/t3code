import {
  EMBED_KEY_MESSAGE,
  EMBED_NUMBER_KEYS,
  type EmbedHostKeyMessage,
  type EmbedReadyMessage,
  type EmbedRouteRefusedMessage,
} from "@t3tools/contracts";

const EMBED_PATH_PREFIX = "/embed/";

export const EMBED_THEME_MESSAGE = "t3-embed/theme";
export const EMBED_OPEN_MESSAGE = "t3-embed/open";
const EMBED_CLEAR_MESSAGE = "t3-embed/clear";
const EMBED_KEYS_MESSAGE = "t3-embed/keys";
export const EMBED_CLEAR_REQUEST_MESSAGE = "t3-embed/clear-request";
export const EMBED_COMPOSER_FOCUS_MESSAGE = "t3-embed/composer-focus";
const EMBED_COMPOSER_MESSAGE = "t3-embed/composer";
export const EMBED_CONTROLS_MESSAGE = "t3-embed/composer-controls";
export const EMBED_LINK_ASK_MESSAGE = "t3-embed/link-ask";
const EMBED_HOST_SEND_MESSAGE = "t3-embed/host-send";
export const EMBED_SEND_MESSAGE = "t3-embed/send";
const EMBED_SEND_RESULT_MESSAGE = "t3-embed/send-result";
const EMBED_AUDIENCE_MESSAGE = "t3-embed/audience";
const EMBED_REVEAL_MESSAGE = "t3-embed/reveal";
export const EMBED_REVEALED_MESSAGE = "t3-embed/revealed";
export const EMBED_PENDING_SEND_ACTION_MESSAGE = "t3-embed/pending-send-action";
export const EMBED_SEND_MARK_MESSAGE = "t3-embed/send-mark";
export const EMBED_PRESS_MESSAGE = "t3-embed/press";
const EMBED_PRESS_RESULT_MESSAGE = "t3-embed/press-result";
const EMBED_HOST_PRESS_MESSAGE = "t3-embed/host-press";
const EMBED_PAIR_MESSAGE = "t3-embed/pair";
export const EMBED_PAIR_RESULT_MESSAGE = "t3-embed/pair-result";
export const EMBED_CONNECTION_MESSAGE = "t3-embed/connection";
export const EMBED_HOST_VOICE_MESSAGE = "t3-embed/host-voice";
export const EMBED_HOST_VOICE_PRESS_MESSAGE = "t3-embed/host-voice-press";

export type EmbedPendingSendAction = "retry" | "discard";

export type EmbedSendWhen = "queue" | "steer";

export type EmbedSendMilestone = "enter" | "drawn" | "accepted" | "turnStarted" | "word";

export type EmbedSendFailure =
  | "rejected"
  | "connection"
  | "interrupted"
  | "host-refused"
  | "host-unanswered"
  | "host-unavailable";

export type EmbedSendMark =
  | { readonly mark: EmbedSendMilestone; readonly messageId: string }
  | { readonly mark: "failed"; readonly messageId: string; readonly reason: EmbedSendFailure }
  | { readonly mark: "waiting"; readonly messageId: string; readonly reason: string }
  | {
      readonly mark: "uploads";
      readonly messageId: string | null;
      readonly state: "busy" | "idle";
    };

export type EmbedSendOutcome =
  | { readonly requestId: string; readonly outcome: "sent" | "held" }
  | { readonly requestId: string; readonly outcome: "refused"; readonly message: string };

export type EmbedScheme = "light" | "dark";

export type EmbedThemeMessage = {
  readonly type: typeof EMBED_THEME_MESSAGE;
  readonly scheme: EmbedScheme;
  readonly vars: Readonly<Record<string, string>>;
};

export type EmbedRevealRequest = { readonly requestId: string; readonly id: string };

export type EmbedPress = {
  readonly thread: string;
  readonly item: string;
  readonly server: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
};

export type EmbedPair = {
  readonly requestId: string | null;
  readonly environmentId: string;
  readonly pairingUrl: string;
  readonly alsoAt: ReadonlyArray<string>;
};

export type EmbedPairResult = {
  readonly requestId: string | null;
  readonly environmentId: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly failureCause?: string;
  readonly routes?: ReadonlyArray<string>;
};

export type EmbedConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "backoff"
  | "connected"
  | "blocked"
  | "refused"
  | "unknown";

export type EmbedConnectionReport = {
  readonly environmentId: string;
  readonly phase: EmbedConnectionPhase;
  readonly reason: string | null;
  readonly routeKind: string | null;
  readonly hop: string | null;
  readonly failureCause: string | null;
  readonly httpStatus: number | null;
};

export type EmbedOutboundMessage =
  | EmbedReadyMessage
  | (EmbedPairResult & { readonly type: typeof EMBED_PAIR_RESULT_MESSAGE })
  | (EmbedConnectionReport & { readonly type: typeof EMBED_CONNECTION_MESSAGE })
  | EmbedRouteRefusedMessage
  | EmbedHostKeyMessage
  | (EmbedSendMark & {
      readonly type: typeof EMBED_SEND_MARK_MESSAGE;
      readonly thread: string;
      readonly at: number;
    })
  | (EmbedRevealRequest & { readonly type: typeof EMBED_REVEALED_MESSAGE; readonly found: boolean })
  | (EmbedPress & { readonly type: typeof EMBED_PRESS_MESSAGE; readonly requestId: string })
  | { readonly type: typeof EMBED_KEY_MESSAGE; readonly key: string }
  | { readonly type: typeof EMBED_OPEN_MESSAGE; readonly url: string; readonly tab?: true }
  | { readonly type: typeof EMBED_LINK_ASK_MESSAGE; readonly urls: ReadonlyArray<string> }
  | {
      readonly type: typeof EMBED_CLEAR_REQUEST_MESSAGE;
      readonly thread: string;
      readonly at: string;
      readonly item: string | null;
    }
  | { readonly type: typeof EMBED_COMPOSER_FOCUS_MESSAGE; readonly focused: boolean }
  | { readonly type: typeof EMBED_CONTROLS_MESSAGE; readonly shown: boolean }
  | { readonly type: typeof EMBED_HOST_VOICE_PRESS_MESSAGE }
  | {
      readonly type: typeof EMBED_PENDING_SEND_ACTION_MESSAGE;
      readonly thread: string;
      readonly requestId: string;
      readonly action: EmbedPendingSendAction;
    }
  | {
      readonly type: typeof EMBED_SEND_MESSAGE;
      readonly direct?: true;
      readonly thread: string;
      readonly requestId: string;
      readonly commandId: string;
      readonly messageId: string;
      readonly text: string;
      readonly when: EmbedSendWhen;
    };

export type EmbedControls = "shown" | "hidden";

export type EmbedComposerMessage = {
  readonly controls: EmbedControls | null;
  readonly key: string | null;
};

export type EmbedClearMark = { readonly at: string; readonly item: string | null };

export type EmbedClearMessage = {
  readonly thread: string;
  readonly mark: EmbedClearMark | null;
};

const MAX_THEME_VARS = 256;
const MAX_VALUE_LENGTH = 200;
const VAR_NAME = /^--[a-z0-9-]{1,64}$/;
const CLEAR_THREAD = /^[A-Za-z0-9:._-]{1,128}$/;
const MAX_ITEM_LENGTH = 200;
const UNSAFE_VALUE = /[;{}<>\\]|url\(|expression\(|@import/i;

export function isEmbedPath(pathname: string): boolean {
  return pathname.startsWith(EMBED_PATH_PREFIX);
}

export function inEmbedPage(): boolean {
  return typeof window !== "undefined" && isEmbedPath(window.location.pathname);
}

export function inRailsDoor(): boolean {
  return (
    inEmbedPage() ||
    (typeof window !== "undefined" && window.location.hostname.endsWith(".t3.rails.so"))
  );
}

export function readEmbedScheme(value: unknown): EmbedScheme | null {
  return value === "light" || value === "dark" ? value : null;
}

export function readEmbedThemeMessage(data: unknown): EmbedThemeMessage | null {
  const message = readMessage(data, EMBED_THEME_MESSAGE);
  if (message === null) return null;
  const scheme = readEmbedScheme(message.scheme);
  if (scheme === null) return null;
  const vars: Record<string, string> = {};
  const raw = message.vars;
  if (typeof raw === "object" && raw !== null) {
    for (const [name, value] of Object.entries(raw).slice(0, MAX_THEME_VARS)) {
      if (!VAR_NAME.test(name) || typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_VALUE_LENGTH) continue;
      if (UNSAFE_VALUE.test(trimmed)) continue;
      vars[name] = trimmed;
    }
  }
  return { type: EMBED_THEME_MESSAGE, scheme, vars };
}

function readMessage(data: unknown, type: string): Record<string, unknown> | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  return message.type === type ? message : null;
}

function readMarkTime(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

export function readEmbedClearMessage(data: unknown): EmbedClearMessage | null {
  const message = readMessage(data, EMBED_CLEAR_MESSAGE);
  if (message === null) return null;
  const thread = message.thread;
  if (typeof thread !== "string" || !CLEAR_THREAD.test(thread)) return null;
  if (message.at === null || message.at === undefined) return { thread, mark: null };
  const at = readMarkTime(message.at);
  const item = message.item;
  const validItem =
    item === null ||
    item === undefined ||
    (typeof item === "string" && item.length > 0 && item.length <= MAX_ITEM_LENGTH);
  if (at === null || !validItem) return null;
  return { thread, mark: { at, item: typeof item === "string" ? item : null } };
}

export function readEmbedKeysMessage(data: unknown): { readonly kClears: boolean } | null {
  const message = readMessage(data, EMBED_KEYS_MESSAGE);
  return message === null ? null : { kClears: message.k_clears === true };
}

const HOST_CHORD = /^(?:(?:Mod|Ctrl|Alt|Shift)\+){1,4}[A-Za-z0-9\\[\],./;'`=-]$/;

export function readEmbedControls(value: unknown): EmbedControls | null {
  return value === "shown" || value === "hidden" ? value : null;
}

export function readEmbedComposerMessage(data: unknown): EmbedComposerMessage | null {
  const message = readMessage(data, EMBED_COMPOSER_MESSAGE);
  if (message === null) return null;
  const key = typeof message.key === "string" && HOST_CHORD.test(message.key) ? message.key : null;
  return { controls: readEmbedControls(message.controls), key };
}

const CODE_NAMES: Readonly<Record<string, string>> = {
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Equal: "=",
  Minus: "-",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
};

function keyOfCode(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  return CODE_NAMES[code] ?? code;
}

export function pressedHostChord(event: KeyboardEvent, chord: string, mac: boolean): boolean {
  const parts = chord.split("+");
  const key = parts.pop() ?? "";
  const mod = mac ? event.metaKey : event.ctrlKey;
  const ctrl = mac ? event.ctrlKey : event.metaKey;
  return (
    mod === parts.includes("Mod") &&
    ctrl === parts.includes("Ctrl") &&
    event.altKey === parts.includes("Alt") &&
    event.shiftKey === parts.includes("Shift") &&
    keyOfCode(event.code).toUpperCase() === key.toUpperCase()
  );
}

export function hostChordWords(chord: string, mac: boolean): string {
  const words: Readonly<Record<string, string>> = mac
    ? { Mod: "⌘", Shift: "⇧", Alt: "⌥", Ctrl: "⌃" }
    : { Mod: "Ctrl" };
  const parts = chord.split("+").map((part) => words[part] ?? part);
  return mac ? parts.join("") : parts.join("+");
}

export function isClearCommand(text: string): boolean {
  return /^\/clear$/i.test(text.trim());
}

export function isEmbedClearCommand(text: string): boolean {
  return inEmbedPage() && isClearCommand(text);
}

const SHIFT_CHORDS: Readonly<Record<string, string>> = {
  KeyT: "mod+shift+t",
  KeyK: "mod+shift+k",
};
const LETTER_CHORDS: Readonly<Record<string, string>> = {
  KeyK: "mod+k",
  KeyW: "mod+w",
  KeyT: "mod+t",
  Comma: "mod+,",
};

export function reservedEmbedChord(event: KeyboardEvent, mac: boolean): string | null {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.altKey) return null;
  if (event.shiftKey) return SHIFT_CHORDS[event.code] ?? null;
  return LETTER_CHORDS[event.code] ?? null;
}

export function embedHostKey(event: KeyboardEvent, mac: boolean): EmbedHostKeyMessage | null {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return null;
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
    const digit = EMBED_NUMBER_KEYS.find((key) => event.code === `Digit${key}`);
    if (digit !== undefined) {
      return {
        type: EMBED_KEY_MESSAGE,
        key: digit,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        shift: false,
      };
    }
  }
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return null;
  if (event.code === "KeyE") {
    return {
      type: EMBED_KEY_MESSAGE,
      key: event.shiftKey ? "E" : "e",
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      shift: event.shiftKey,
    };
  }
  if (event.code === "KeyI" && event.shiftKey) {
    return {
      type: EMBED_KEY_MESSAGE,
      key: "I",
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      shift: true,
    };
  }
  return null;
}

export function normalizeEmbedOrigins(entries: ReadonlyArray<string>): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const entry of entries) {
    if (!URL.canParse(entry)) continue;
    const origin = new URL(entry).origin;
    if (origin !== "null") origins.add(origin);
  }
  return origins;
}

export function readEmbedHostSendMessage(data: unknown): { readonly on: boolean } | null {
  const message = readMessage(data, EMBED_HOST_SEND_MESSAGE);
  return message === null ? null : { on: message.on === true };
}

export function readEmbedAudienceMessage(
  data: unknown,
): { readonly shown: boolean; readonly replies: boolean } | null {
  const message = readMessage(data, EMBED_AUDIENCE_MESSAGE);
  return message === null
    ? null
    : { shown: message.shown === true, replies: message.replies === true };
}

const SEND_REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;

export function readEmbedRevealMessage(data: unknown): EmbedRevealRequest | null {
  const message = readMessage(data, EMBED_REVEAL_MESSAGE);
  if (message === null) return null;
  const { requestId, id } = message;
  if (typeof requestId !== "string" || !SEND_REQUEST_ID.test(requestId)) return null;
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ITEM_LENGTH) return null;
  return { requestId, id };
}

export function readEmbedPressResultMessage(
  data: unknown,
): { readonly requestId: string; readonly witnessed: boolean } | null {
  const message = readMessage(data, EMBED_PRESS_RESULT_MESSAGE);
  const requestId = message?.requestId;
  return typeof requestId === "string" && SEND_REQUEST_ID.test(requestId)
    ? { requestId, witnessed: message?.witnessed === true }
    : null;
}

export function readEmbedHostPressMessage(data: unknown): boolean {
  return readMessage(data, EMBED_HOST_PRESS_MESSAGE)?.version === 1;
}

const MAX_REFUSAL_LENGTH = 400;

export function readEmbedSendResultMessage(data: unknown): EmbedSendOutcome | null {
  const message = readMessage(data, EMBED_SEND_RESULT_MESSAGE);
  if (message === null) return null;
  const requestId = message.requestId;
  if (typeof requestId !== "string" || !SEND_REQUEST_ID.test(requestId)) return null;
  if (message.outcome === "sent" || message.outcome === "held") {
    return { requestId, outcome: message.outcome };
  }
  if (message.outcome !== "refused") return null;
  const text = typeof message.message === "string" ? message.message.trim() : "";
  return {
    requestId,
    outcome: "refused",
    message: text.slice(0, MAX_REFUSAL_LENGTH) || "The message wasn't sent.",
  };
}

const MAX_PAIR_ADDRESSES = 8;
const MAX_URL_LENGTH = 2048;

function readWebUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || !URL.canParse(value)) {
    return null;
  }
  const protocol = new URL(value).protocol;
  return protocol === "https:" || protocol === "http:" ? value : null;
}

export function readEmbedPairMessage(data: unknown): EmbedPair | null {
  const message = readMessage(data, EMBED_PAIR_MESSAGE);
  if (message === null) return null;
  const { environmentId } = message;
  if (typeof environmentId !== "string" || !CLEAR_THREAD.test(environmentId)) return null;
  const pairingUrl = readWebUrl(message.pairingUrl);
  if (pairingUrl === null) return null;
  const alsoAt = Array.isArray(message.alsoAt)
    ? message.alsoAt.slice(0, MAX_PAIR_ADDRESSES).flatMap((entry) => readWebUrl(entry) ?? [])
    : [];
  const requestId =
    typeof message.requestId === "string" && CLEAR_THREAD.test(message.requestId)
      ? message.requestId
      : null;
  return { requestId, environmentId, pairingUrl, alsoAt };
}
