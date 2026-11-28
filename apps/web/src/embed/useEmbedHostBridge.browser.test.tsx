import { EMBED_KEY_MESSAGE, type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { useChatShortcuts } from "../components/chat/useChatShortcuts";
import { render } from "../../test/render";
import { embedHostKey } from "./embedProtocol";
import { useEmbedHostBridge } from "./useEmbedHostBridge";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const effortKeybindings: ResolvedKeybindingsConfig = [
  {
    command: "composer.effort",
    shortcut: {
      key: "e",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    },
  },
];

function EmbeddedChatHarness(props: {
  readonly embedded: boolean;
  readonly openedControls: Array<string>;
  readonly composerKeys: Array<string>;
}) {
  if (props.embedded) {
    return (
      <BridgeWrapper openedControls={props.openedControls} composerKeys={props.composerKeys} />
    );
  }
  return <ChatChild openedControls={props.openedControls} composerKeys={props.composerKeys} />;
}

function BridgeWrapper(props: {
  readonly openedControls: Array<string>;
  readonly composerKeys: Array<string>;
}) {
  useEmbedHostBridge(window.location.origin, false, "thread-1");
  return <ChatChild openedControls={props.openedControls} composerKeys={props.composerKeys} />;
}

function ChatChild(props: {
  readonly openedControls: Array<string>;
  readonly composerKeys: Array<string>;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: effortKeybindings,
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        openControl: (control) => {
          props.openedControls.push(control);
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });

  return (
    <div
      data-testid="composer-editor"
      contentEditable
      suppressContentEditableWarning
      tabIndex={0}
      onKeyDown={(event) => {
        props.composerKeys.push(event.code || event.key);
      }}
    />
  );
}

// router: false because this harness only mounts the embed bridge and chat shortcut listeners.
const options = { router: false } as const;

function pressInComposer(init: KeyboardEventInit): KeyboardEvent {
  const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  if (editor === null) throw new Error("missing composer editor");
  editor.focus();
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  editor.dispatchEvent(event);
  return event;
}

describe("embedHostKey", () => {
  it.each([
    [
      true,
      { key: "e", code: "KeyE", metaKey: true },
      { type: EMBED_KEY_MESSAGE, key: "e", meta: true, ctrl: false, shift: false },
    ],
    [
      true,
      { key: "E", code: "KeyE", metaKey: true, shiftKey: true },
      { type: EMBED_KEY_MESSAGE, key: "E", meta: true, ctrl: false, shift: true },
    ],
    [
      true,
      { key: "I", code: "KeyI", metaKey: true, shiftKey: true },
      { type: EMBED_KEY_MESSAGE, key: "I", meta: true, ctrl: false, shift: true },
    ],
    [
      false,
      { key: "e", code: "KeyE", ctrlKey: true },
      { type: EMBED_KEY_MESSAGE, key: "e", meta: false, ctrl: true, shift: false },
    ],
    [
      false,
      { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true },
      { type: EMBED_KEY_MESSAGE, key: "E", meta: false, ctrl: true, shift: true },
    ],
    [
      false,
      { key: "I", code: "KeyI", ctrlKey: true, shiftKey: true },
      { type: EMBED_KEY_MESSAGE, key: "I", meta: false, ctrl: true, shift: true },
    ],
    [
      true,
      { key: "3", code: "Digit3", metaKey: true },
      { type: EMBED_KEY_MESSAGE, key: "3", meta: true, ctrl: false, shift: false },
    ],
    [
      false,
      { key: "9", code: "Digit9", ctrlKey: true },
      { type: EMBED_KEY_MESSAGE, key: "9", meta: false, ctrl: true, shift: false },
    ],
  ])("forwards mac=%s %j", (mac, init, expected) => {
    expect(embedHostKey(new KeyboardEvent("keydown", init), mac)).toEqual(expected);
  });

  it.each([
    [true, { key: "e", code: "KeyE", ctrlKey: true }],
    [true, { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true }],
    [true, { key: "I", code: "KeyI", ctrlKey: true, shiftKey: true }],
    [true, { key: "i", code: "KeyI", metaKey: true }],
    [false, { key: "i", code: "KeyI", ctrlKey: true }],
    [false, { key: "e", code: "KeyE", metaKey: true }],
    [true, { key: "e", code: "KeyE", metaKey: true, altKey: true }],
    [true, { key: "e", code: "KeyE", metaKey: true, ctrlKey: true }],
    [true, { key: "1", code: "Digit1", metaKey: true, shiftKey: true }],
    [true, { key: "e", code: "KeyE", metaKey: true, isComposing: true }],
    [true, { key: "e", code: "KeyE" }],
  ])("ignores mac=%s %j", (mac, init) => {
    expect(embedHostKey(new KeyboardEvent("keydown", init), mac)).toBeNull();
  });
});

describe("useEmbedHostBridge keyboard forwarding", () => {
  it("forwards Cmd+E, Shift+Cmd+E, Shift+Cmd+I from a focused composer on macOS without triggering composer.effort or editor handlers", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const posted: Array<unknown> = [];
    using _post = vi.spyOn(window, "postMessage").mockImplementation((message) => {
      posted.push(message);
    });
    const openedControls: Array<string> = [];
    const composerKeys: Array<string> = [];
    await using _screen = await render(
      <EmbeddedChatHarness embedded openedControls={openedControls} composerKeys={composerKeys} />,
      options,
    );

    const cmdE = pressInComposer({ key: "e", code: "KeyE", metaKey: true });
    const shiftCmdE = pressInComposer({ key: "E", code: "KeyE", metaKey: true, shiftKey: true });
    const shiftCmdERepeat = pressInComposer({
      key: "E",
      code: "KeyE",
      metaKey: true,
      shiftKey: true,
      repeat: true,
    });
    const shiftCmdI = pressInComposer({ key: "I", code: "KeyI", metaKey: true, shiftKey: true });
    const cmd2 = pressInComposer({ key: "2", code: "Digit2", metaKey: true });

    expect(cmdE.defaultPrevented).toBe(true);
    expect(shiftCmdE.defaultPrevented).toBe(true);
    expect(shiftCmdERepeat.defaultPrevented).toBe(true);
    expect(shiftCmdI.defaultPrevented).toBe(true);
    expect(cmd2.defaultPrevented).toBe(true);
    expect(openedControls).toEqual([]);
    expect(composerKeys).toEqual([]);
    expect(
      posted.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === EMBED_KEY_MESSAGE,
      ),
    ).toEqual([
      { type: EMBED_KEY_MESSAGE, key: "e", meta: true, ctrl: false, shift: false },
      { type: EMBED_KEY_MESSAGE, key: "E", meta: true, ctrl: false, shift: true },
      { type: EMBED_KEY_MESSAGE, key: "I", meta: true, ctrl: false, shift: true },
      { type: EMBED_KEY_MESSAGE, key: "2", meta: true, ctrl: false, shift: false },
    ]);

    const macCtrlE = pressInComposer({ key: "e", code: "KeyE", ctrlKey: true });
    const cmdI = pressInComposer({ key: "i", code: "KeyI", metaKey: true });
    const plainE = pressInComposer({ key: "e", code: "KeyE" });

    expect(macCtrlE.defaultPrevented).toBe(false);
    expect(cmdI.defaultPrevented).toBe(false);
    expect(plainE.defaultPrevented).toBe(false);
    expect(composerKeys).toEqual(["KeyE", "KeyI", "KeyE"]);
  });

  it("forwards Ctrl+E, Shift+Ctrl+E, Shift+Ctrl+I from a focused composer on non-Mac", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const posted: Array<unknown> = [];
    using _post = vi.spyOn(window, "postMessage").mockImplementation((message) => {
      posted.push(message);
    });
    const openedControls: Array<string> = [];
    const composerKeys: Array<string> = [];
    await using _screen = await render(
      <EmbeddedChatHarness embedded openedControls={openedControls} composerKeys={composerKeys} />,
      options,
    );

    const ctrlE = pressInComposer({ key: "e", code: "KeyE", ctrlKey: true });
    const shiftCtrlE = pressInComposer({ key: "E", code: "KeyE", ctrlKey: true, shiftKey: true });
    const shiftCtrlI = pressInComposer({ key: "I", code: "KeyI", ctrlKey: true, shiftKey: true });
    const ctrlI = pressInComposer({ key: "i", code: "KeyI", ctrlKey: true });
    const metaE = pressInComposer({ key: "e", code: "KeyE", metaKey: true });

    expect(ctrlE.defaultPrevented).toBe(true);
    expect(shiftCtrlE.defaultPrevented).toBe(true);
    expect(shiftCtrlI.defaultPrevented).toBe(true);
    expect(ctrlI.defaultPrevented).toBe(false);
    expect(metaE.defaultPrevented).toBe(false);
    expect(openedControls).toEqual([]);
    expect(composerKeys).toEqual(["KeyI", "KeyE"]);
    expect(
      posted.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === EMBED_KEY_MESSAGE,
      ),
    ).toEqual([
      { type: EMBED_KEY_MESSAGE, key: "e", meta: false, ctrl: true, shift: false },
      { type: EMBED_KEY_MESSAGE, key: "E", meta: false, ctrl: true, shift: true },
      { type: EMBED_KEY_MESSAGE, key: "I", meta: false, ctrl: true, shift: true },
    ]);
  });

  it("leaves standalone non-embedded chat shortcuts untouched", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const posted: Array<unknown> = [];
    using _post = vi.spyOn(window, "postMessage").mockImplementation((message) => {
      posted.push(message);
    });
    const openedControls: Array<string> = [];
    const composerKeys: Array<string> = [];
    await using _screen = await render(
      <EmbeddedChatHarness
        embedded={false}
        openedControls={openedControls}
        composerKeys={composerKeys}
      />,
      options,
    );

    const cmdE = pressInComposer({ key: "e", code: "KeyE", metaKey: true });
    const shiftCmdE = pressInComposer({ key: "E", code: "KeyE", metaKey: true, shiftKey: true });
    const shiftCmdI = pressInComposer({ key: "I", code: "KeyI", metaKey: true, shiftKey: true });

    expect(cmdE.defaultPrevented).toBe(false);
    expect(shiftCmdE.defaultPrevented).toBe(true);
    expect(shiftCmdI.defaultPrevented).toBe(false);
    expect(openedControls).toEqual(["composer.effort"]);
    expect(composerKeys).toEqual(["KeyE", "KeyI"]);
    expect(posted).toEqual([]);
  });
});
