import {
  isAgentMentionUnread,
  type EnvironmentAgentMention,
} from "@t3tools/client-runtime/state/agent-mentions";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { T, useGT } from "gt-react";
import { AtSignIcon } from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { useUiStateStore } from "../../uiStateStore";
import { cn } from "~/lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RelativeTimeLabel } from "./SidebarThreadRow";
import type { AgentMentionsState } from "./useAgentMentions";

export type SidebarTab = "threads" | "mentions";
const TABS: readonly SidebarTab[] = ["threads", "mentions"];
export const SIDEBAR_MENTIONS_PANEL_ID = "sidebar-mentions-panel";

const mentionThreadKey = (mention: EnvironmentAgentMention) =>
  scopedThreadKey(scopeThreadRef(mention.environmentId, mention.threadId));

/** Mentions whose thread was not opened since; one whose thread the client does not list counts as read. */
export function useUnreadMentions(
  mentions: ReadonlyArray<EnvironmentAgentMention>,
  threadByKey: ReadonlyMap<string, EnvironmentThreadShell>,
): ReadonlySet<EnvironmentAgentMention> {
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  return new Set(
    mentions.filter((mention) => {
      const key = mentionThreadKey(mention);
      const thread = threadByKey.get(key);
      return (
        thread !== undefined &&
        isAgentMentionUnread(
          mention,
          resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisits[key]),
        )
      );
    }),
  );
}

export function SidebarTabs(props: {
  readonly tab: SidebarTab;
  readonly unreadCount: number;
  readonly onChange: (tab: SidebarTab) => void;
}) {
  const gt = useGT();
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target =
      event.key === "Home"
        ? "threads"
        : event.key === "End"
          ? "mentions"
          : event.key === "ArrowLeft" || event.key === "ArrowRight"
            ? TABS.find((tab) => tab !== props.tab)
            : undefined;
    if (target === undefined) return;
    event.preventDefault();
    props.onChange(target);
    event.currentTarget.querySelector<HTMLElement>(`[data-sidebar-tab="${target}"]`)?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={gt`Sidebar`}
      onKeyDown={onKeyDown}
      className="mx-2 mt-2 grid grid-cols-2 gap-0.5 rounded-lg bg-input/40 p-0.5"
    >
      {TABS.map((tab) => {
        const selected = tab === props.tab;
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            data-sidebar-tab={tab}
            aria-selected={selected}
            aria-controls={selected && tab === "mentions" ? SIDEBAR_MENTIONS_PANEL_ID : undefined}
            tabIndex={selected ? 0 : -1}
            onClick={() => props.onChange(tab)}
            className={cn(
              "flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:h-10",
              selected
                ? "bg-background text-sidebar-foreground shadow-xs dark:bg-input"
                : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
            )}
          >
            {tab === "threads" ? <T>Threads</T> : <T>Mentions</T>}
            {tab === "mentions" && props.unreadCount > 0 ? (
              <Badge size="sm" aria-label={gt`${{ count: props.unreadCount }} unread`}>
                {props.unreadCount > 99 ? "99+" : props.unreadCount}
              </Badge>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function SidebarMentions(props: {
  readonly state: AgentMentionsState;
  readonly unread: ReadonlySet<EnvironmentAgentMention>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly routeThreadKey: string | null;
  readonly onOpen: (mention: EnvironmentAgentMention) => void;
  readonly onMarkAllRead: (mentions: ReadonlyArray<EnvironmentAgentMention>) => void;
}) {
  const gt = useGT();
  const { state, unread } = props;
  // Opening a mention reads it; its row stays under New until the tab closes, so no row moves
  // under the pointer.
  const [heldThreadKeys, setHeldThreadKeys] = useState<ReadonlySet<string>>(new Set());
  const [openedMessageId, setOpenedMessageId] = useState<string | null>(null);
  const isNew = (mention: EnvironmentAgentMention) =>
    unread.has(mention) || heldThreadKeys.has(mentionThreadKey(mention));
  const fresh = state.mentions.filter(isNew);
  const earlier = state.mentions.filter((mention) => !isNew(mention));

  const row = (mention: EnvironmentAgentMention) => {
    const threadKey = mentionThreadKey(mention);
    const thread = props.threadByKey.get(threadKey);
    const project = props.projectByKey.get(`${mention.environmentId}:${mention.projectId}`);
    const isUnread = unread.has(mention);
    const isActive = openedMessageId === mention.messageId && props.routeThreadKey === threadKey;
    const environment =
      props.environmentLabelById.size > 1
        ? props.environmentLabelById.get(mention.environmentId)
        : undefined;
    return (
      <li key={`${mention.environmentId}:${mention.messageId}`}>
        <button
          type="button"
          data-agent-mention={mention.messageId}
          aria-current={isActive ? "true" : undefined}
          onClick={() => {
            if (isUnread) setHeldThreadKeys((held) => new Set(held).add(threadKey));
            setOpenedMessageId(mention.messageId);
            props.onOpen(mention);
          }}
          className={cn(
            "flex w-full cursor-pointer gap-2.5 rounded-md p-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
          )}
        >
          {project ? (
            <ProjectFavicon project={project} className="mt-0.5 size-5 shrink-0 rounded-[25%]" />
          ) : (
            <AtSignIcon aria-hidden className="mt-0.5 size-5 shrink-0 opacity-60" />
          )}
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-xs text-sidebar-muted-foreground">
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-sidebar-foreground",
                  isUnread ? "font-semibold" : "font-medium",
                )}
              >
                {thread?.title ?? project?.title ?? gt`Thread`}
              </span>
              {environment ? (
                <span className="max-w-20 shrink-0 truncate">{environment}</span>
              ) : null}
              <span className="shrink-0 tabular-nums">
                <RelativeTimeLabel timestamp={mention.createdAt} />
              </span>
              {isUnread ? (
                <span className="size-2 shrink-0 rounded-full bg-primary">
                  <span className="sr-only">
                    <T>Unread</T>
                  </span>
                </span>
              ) : null}
            </span>
            <span
              className={cn(
                "mt-0.5 line-clamp-2 text-sm [overflow-wrap:anywhere]",
                isUnread ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
              )}
            >
              {mention.snippet}
            </span>
          </span>
        </button>
      </li>
    );
  };
  const section = (heading: ReactNode, mentions: typeof fresh, action?: ReactNode) =>
    mentions.length === 0 ? null : (
      <section>
        <div className="flex h-7 items-center justify-between px-2 text-xs font-medium text-sidebar-muted-foreground">
          <h3>{heading}</h3>
          {action}
        </div>
        <ul className="flex flex-col gap-0.5">{mentions.map(row)}</ul>
      </section>
    );
  const failed = state.failedEnvironmentIds.map((id) => props.environmentLabelById.get(id) ?? id);

  return (
    <div
      id={SIDEBAR_MENTIONS_PANEL_ID}
      role="tabpanel"
      aria-label={gt`Mentions`}
      className="flex flex-col gap-2"
    >
      {failed.length > 0 ? (
        <p role="status" className="px-2 py-1 text-xs text-sidebar-muted-foreground">
          {gt`Couldn't read mentions from ${{ machines: failed.join(", ") }}`}
        </p>
      ) : null}
      {state.mentions.length > 0 ? (
        <>
          {section(
            <T>New</T>,
            fresh,
            unread.size > 0 ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => props.onMarkAllRead([...unread])}
              >
                <T>Mark all read</T>
              </Button>
            ) : null,
          )}
          {section(<T>Earlier</T>, earlier)}
        </>
      ) : state.isLoading ? (
        <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
          <T>Loading mentions…</T>
        </p>
      ) : failed.length > 0 ? null : (
        <div className="flex flex-col items-center gap-1 px-4 py-8 text-center text-xs text-sidebar-muted-foreground">
          <AtSignIcon aria-hidden className="mb-1 size-5 opacity-60" />
          <span className="font-medium text-sidebar-foreground">
            <T>No mentions yet</T>
          </span>
          <T>When an agent writes @Alex in a thread, the message shows here.</T>
        </div>
      )}
    </div>
  );
}
