import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { memo, type KeyboardEvent, type MouseEvent } from "react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { threadEnvironment } from "../../state/threads";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { cn } from "~/lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSidebarRowAccessibility, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { JumpHintBadge, resolveSidebarThreadStatus } from "./SidebarThreadRow";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";

const ICON = "[data-sidebar-agent]";
const UNREACHABLE: ReadonlySet<string> = new Set(["available", "offline", "error", "unsupported"]);

/** Arrow keys walk the icons, as they walk the rows below. */
function handleStripKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const icons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ICON));
  const index = icons.findIndex((icon) => icon === event.target);
  if (index < 0) return;
  const forward =
    getComputedStyle(event.currentTarget).direction === "rtl" ? "ArrowLeft" : "ArrowRight";
  const target =
    event.key === "Home"
      ? icons[0]
      : event.key === "End"
        ? icons.at(-1)
        : event.key === "ArrowLeft" || event.key === "ArrowRight"
          ? icons[index + (event.key === forward ? 1 : -1)]
          : null;
  if (target === null) return;
  event.preventDefault();
  target?.focus();
}

type SidebarAgentIconProps = {
  readonly thread: SidebarThreadSummary;
  readonly project: EnvironmentProject;
  readonly wokeAt: string | null;
  readonly isActive: boolean;
  readonly jumpLabel: string | null;
  readonly onThreadClick: (event: MouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
};

export function SidebarAgentStrip(props: { readonly children: React.ReactNode }) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Agents`}
      data-testid="sidebar-agent-strip"
      data-thread-selection-safe
      onKeyDown={handleStripKeyDown}
      className="flex flex-wrap gap-1 px-2 pt-2"
    >
      {props.children}
    </div>
  );
}

export const SidebarAgentIcon = memo(function SidebarAgentIcon(props: SidebarAgentIconProps) {
  const gt = useGT();
  const { thread, project, isActive, onThreadClick, onContextMenu } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const intentPrefetch = useThreadIntentPrefetch(threadRef);
  const { topStatus } = resolveSidebarThreadStatus(
    thread,
    resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
    props.wokeAt,
    gt,
  );
  // Rows mention a lost machine only while their thread works; an agent's icon always does.
  const offline =
    topStatus?.icon === "connection" ||
    (thread.connectionPhase !== undefined && UNREACHABLE.has(thread.connectionPhase));
  const statusLabel = pendingSync
    ? gt`Pending`
    : (topStatus?.label ?? (offline ? gt`Offline` : null));
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel,
    projectDisplayName: null,
    isActive,
  });
  const icon = topStatus?.icon;
  const working = icon === "working" || icon === "waiting";

  return (
    <SharedTooltipTrigger
      side="bottom"
      label={statusLabel === null ? thread.title : `${thread.title} · ${statusLabel}`}
      render={
        <button
          type="button"
          data-sidebar-agent={threadKey}
          aria-label={accessibility.label}
          aria-current={accessibility.current}
          className={cn(
            "relative inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none pointer-coarse:size-11",
            isActive
              ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-foreground/25 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
              : isSelected
                ? "bg-sidebar-row-selected"
                : "hover:bg-sidebar-row-hover",
          )}
          onClick={(event) => onThreadClick(event, threadRef)}
          onKeyDown={openContextMenuFromKeyboard}
          onContextMenu={(event) => {
            event.preventDefault();
            onContextMenu(
              threadRef,
              { x: event.clientX, y: event.clientY },
              contextMenuSourceOf(event),
            );
          }}
          {...intentPrefetch}
        />
      }
    >
      <ProjectFavicon
        project={project}
        className={cn("size-6.5 rounded-[25%]", offline && "opacity-40 grayscale")}
      />
      {props.jumpLabel !== null ? (
        <span className="pointer-events-none absolute inset-x-0 -bottom-1 flex justify-center">
          <JumpHintBadge label={props.jumpLabel} />
        </span>
      ) : icon !== undefined && icon !== "connection" ? (
        <span
          aria-hidden
          data-agent-mark={working ? "working" : "attention"}
          className={cn(
            "absolute end-0.5 top-0.5 size-2.5 rounded-full border-2 border-sidebar",
            topStatus?.className,
            // A hollow mark while it works, a filled one when there is something to read or answer.
            working ? "bg-sidebar ring-1 ring-inset ring-current" : "bg-current",
          )}
        />
      ) : null}
    </SharedTooltipTrigger>
  );
});
