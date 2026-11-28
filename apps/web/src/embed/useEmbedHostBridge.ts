import { EMBED_KEY_MESSAGE } from "@t3tools/contracts";
import { useEffect, useLayoutEffect } from "react";

import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import { isMacPlatform } from "../lib/utils";
import {
  channelForSpot,
  connectEmbedHost,
  fromEmbedHost,
  openThroughEmbedHost,
  postToEmbedHost,
} from "./embedHost";
import {
  applyEmbedClearMessage,
  embedKClears,
  requestEmbedClear,
  setEmbedKClears,
  startEmbedClear,
} from "./embedClear";
import { applyEmbedAudienceMessage } from "./embedAudience";
import { revealEmbedRow } from "./embedReveal";
import { applyEmbedComposerMessage, embedControlsKey, toggleEmbedControls } from "./embedComposer";
import { applyEmbedSendResult, setEmbedHostSend } from "./embedHostSend";
import { applyEmbedPendingSendsMessage } from "./embedPendingSends";
import { applyEmbedPair } from "./embedPairing";
import { applyEmbedHostPress, applyEmbedPressResult } from "./embedPress";
import { applyEmbedHostVoice, readEmbedHostVoiceMessage } from "./embedHostVoice";
import { watchEmbedUploads } from "./embedUploads";
import {
  EMBED_COMPOSER_FOCUS_MESSAGE,
  embedHostKey,
  isEmbedPath,
  pressedHostChord,
  readEmbedAudienceMessage,
  readEmbedClearMessage,
  readEmbedComposerMessage,
  readEmbedHostPressMessage,
  readEmbedHostSendMessage,
  readEmbedKeysMessage,
  readEmbedPairMessage,
  readEmbedPressResultMessage,
  readEmbedRevealMessage,
  readEmbedSendResultMessage,
  readEmbedThemeMessage,
  reservedEmbedChord,
} from "./embedProtocol";
import { loadEmbedFonts, readEmbedFonts } from "./embedFonts";
import { applyEmbedLinksMessage, isEmbedRailsUrl } from "./embedLinks";
import { takeEarlyEmbedTheme } from "./embedEarlyTheme";
import { applyEmbedTheme, themeFromEmbedMessage } from "./embedTheme";

const COMPOSER_SELECTOR = '[data-testid="composer-editor"]';

function composerFocused(): boolean {
  const active = document.activeElement;
  return (
    document.hasFocus() && active instanceof Element && active.closest(COMPOSER_SELECTOR) !== null
  );
}

function clearsView(key: string): boolean {
  return key === "mod+shift+k" || (key === "mod+k" && embedKClears() && composerFocused());
}

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

function leavingLink(event: MouseEvent): URL | null {
  if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return null;
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return null;
  if (!URL.canParse(anchor.href)) return null;
  const url = new URL(anchor.href);
  if (!OPENABLE_PROTOCOLS.has(url.protocol)) return null;
  const leaves =
    url.origin !== window.location.origin || anchor.target === "_blank" || opensStockClient(url);
  return leaves ? url : null;
}

function opensStockClient(url: URL): boolean {
  const path = url.pathname;
  return url.origin === window.location.origin && !isEmbedPath(path) && !isDevProxiedPath(path);
}

export function useEmbedHostBridge(origin: string, framed: boolean, threadId: string | null): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the capture keydown listener before child shortcut effects attach
  useLayoutEffect(() => {
    const mac = isMacPlatform(navigator.platform);
    const onKeyDown = (event: KeyboardEvent) => {
      const controlsKey = embedControlsKey();
      if (controlsKey !== null && pressedHostChord(event, controlsKey, mac)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) toggleEmbedControls();
        return;
      }
      const hostKey = embedHostKey(event, mac);
      if (hostKey !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) postToEmbedHost(hostKey);
        return;
      }
      const key = reservedEmbedChord(event, mac);
      if (key === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (clearsView(key)) requestEmbedClear();
      else postToEmbedHost({ type: EMBED_KEY_MESSAGE, key });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- connects the host channel and window listeners for the embed's lifetime
  useEffect(() => {
    const channel = channelForSpot({ origin, framed });
    const disconnect = connectEmbedHost(channel);
    let focused = false;
    const reportFocus = () => {
      const next = composerFocused();
      if (next === focused) return;
      focused = next;
      postToEmbedHost({ type: EMBED_COMPOSER_FOCUS_MESSAGE, focused });
    };
    const onFocusChange = () => queueMicrotask(reportFocus);
    const mac = isMacPlatform(navigator.platform);
    const onMessage = (event: MessageEvent) => {
      if (!fromEmbedHost(channel, event)) return;
      const theme = readEmbedThemeMessage(event.data);
      if (theme !== null) {
        applyEmbedTheme(themeFromEmbedMessage(theme));
        loadEmbedFonts(readEmbedFonts(event.data));
      }
      const clear = readEmbedClearMessage(event.data);
      if (clear !== null) applyEmbedClearMessage(clear);
      const keys = readEmbedKeysMessage(event.data);
      if (keys !== null) setEmbedKClears(keys.kClears);
      const composer = readEmbedComposerMessage(event.data);
      if (composer !== null) applyEmbedComposerMessage(composer);
      const hostSend = readEmbedHostSendMessage(event.data);
      if (hostSend !== null) setEmbedHostSend(hostSend.on);
      const hostVoice = readEmbedHostVoiceMessage(event.data);
      if (hostVoice !== null) applyEmbedHostVoice(hostVoice);
      const audience = readEmbedAudienceMessage(event.data);
      if (audience !== null) applyEmbedAudienceMessage(audience);
      const reveal = readEmbedRevealMessage(event.data);
      if (reveal !== null) revealEmbedRow(reveal);
      const sendResult = readEmbedSendResultMessage(event.data);
      if (sendResult !== null) applyEmbedSendResult(sendResult);
      const pressResult = readEmbedPressResultMessage(event.data);
      if (pressResult !== null) applyEmbedPressResult(pressResult.requestId, pressResult.witnessed);
      if (readEmbedHostPressMessage(event.data)) applyEmbedHostPress();
      const pair = readEmbedPairMessage(event.data);
      if (pair !== null) applyEmbedPair(pair);
      applyEmbedLinksMessage(event.data);
      applyEmbedPendingSendsMessage(event.data);
    };
    const early = takeEarlyEmbedTheme();
    if (early !== null) onMessage(early);
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (anchor?.querySelector("[data-rails-link-gone]")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const url = leavingLink(event);
      if (url === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (opensStockClient(url)) return;
      const tab = event.button === 1 || (mac ? event.metaKey : event.ctrlKey);
      openThroughEmbedHost(url.href, tab && isEmbedRailsUrl(url.href));
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("click", onClick, true);
    window.addEventListener("auxclick", onClick, true);
    window.addEventListener("focusin", onFocusChange);
    window.addEventListener("focusout", onFocusChange);
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("auxclick", onClick, true);
      window.removeEventListener("focusin", onFocusChange);
      window.removeEventListener("focusout", onFocusChange);
      window.removeEventListener("focus", onFocusChange);
      window.removeEventListener("blur", onFocusChange);
      disconnect();
    };
  }, [origin, framed]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the shown thread's clear state and uploads
  useEffect(() => {
    if (threadId === null) return;
    const stopClear = startEmbedClear(threadId);
    const stopUploads = watchEmbedUploads(threadId);
    return () => {
      stopClear();
      stopUploads();
    };
  }, [threadId]);
}
