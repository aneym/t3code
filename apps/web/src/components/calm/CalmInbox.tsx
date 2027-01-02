import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSidebarThreadStatus, ThreadTopStatusLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import type { CalmInboxItem } from "./calmSidebar.logic";

const INBOX_PREVIEW_COUNT = 5;

/** One line per thread that needs the user. Renders nothing when nothing does. */
export function CalmInbox(props: {
  readonly items: readonly CalmInboxItem[];
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly onDismiss: (item: CalmInboxItem) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (props.items.length === 0) return null;
  const updates = props.items.filter((item) => item.kind === "update");
  const shown = expanded ? props.items : props.items.slice(0, INBOX_PREVIEW_COUNT);
  return (
    <section aria-label={gt`Inbox`} data-testid="calm-inbox" className="group/inbox mb-3">
      <div className="flex h-7 items-center gap-1.5 px-2 text-xs font-medium text-sidebar-muted-foreground">
        <h3>
          <T>Inbox</T>
        </h3>
        <span className="font-normal tabular-nums opacity-70">{props.items.length}</span>
        {updates.length > 0 ? (
          <span className="ms-auto opacity-0 focus-within:opacity-100 group-hover/inbox:opacity-100 pointer-coarse:opacity-100">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => updates.forEach(props.onDismiss)}
            >
              <T>Mark all read</T>
            </Button>
          </span>
        ) : null}
      </div>
      <ul className="flex flex-col gap-px">
        {shown.map((item) => {
          const { thread } = item;
          const project = props.projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
          const { topStatus } = resolveSidebarThreadStatus(
            thread,
            item.lastVisitedAt,
            item.wokeAt,
            gt,
          );
          return (
            <li key={item.key} className="group/inbox-row relative">
              <button
                type="button"
                data-calm-inbox-item={item.key}
                data-inbox-kind={item.kind}
                onClick={() => props.onOpen(scopeThreadRef(thread.environmentId, thread.id))}
                className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-start text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:pe-10"
              >
                {project ? (
                  <ProjectFavicon project={project} className="size-4 shrink-0" />
                ) : (
                  <span aria-hidden className="size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
                  {thread.title}
                </span>
                <span className="flex size-4 shrink-0 items-center justify-center group-focus-within/inbox-row:opacity-0 group-hover/inbox-row:opacity-0 pointer-coarse:opacity-100!">
                  {topStatus ? <ThreadTopStatusLabel topStatus={topStatus} /> : null}
                </span>
              </button>
              <span className="absolute inset-y-0 end-1 flex items-center opacity-0 focus-within:opacity-100 group-hover/inbox-row:opacity-100 pointer-coarse:opacity-100">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Dismiss ${{ title: thread.title }}`}
                  onClick={() => props.onDismiss(item)}
                >
                  <XIcon />
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      {props.items.length > INBOX_PREVIEW_COUNT ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="mt-0.5"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? gt`Show less`
            : gt`Show ${{ count: props.items.length - INBOX_PREVIEW_COUNT }} more`}
        </Button>
      ) : null}
    </section>
  );
}
