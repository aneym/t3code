import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";

/** Heads the pinned projects: one click tucks them all away, and + picks which ones are pinned. */
export function CalmProjectsHeader(props: {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly projects: readonly SidebarProjectSnapshot[];
  readonly canPin: (group: SidebarProjectSnapshot) => boolean;
  readonly onSetPinned: (group: SidebarProjectSnapshot, pinned: boolean) => void;
}) {
  const gt = useGT();
  const choices = props.projects
    .filter((group) => !group.archived)
    .toSorted(
      (left, right) =>
        Number(right.pinned) - Number(left.pinned) ||
        left.displayName.localeCompare(right.displayName),
    );
  return (
    <li className="group/calm-projects relative mt-3 list-none">
      <CollapsibleSectionHeader
        data-sidebar-row="calm:projects"
        data-testid="calm-projects-toggle"
        expanded={props.expanded}
        onClick={props.onToggle}
      >
        {gt`Projects`}
      </CollapsibleSectionHeader>
      <span className="absolute inset-y-0 end-6 flex items-center bg-sidebar opacity-0 focus-within:opacity-100 group-hover/calm-projects:opacity-100 has-[[aria-expanded=true]]:opacity-100 pointer-coarse:opacity-100">
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Choose pinned projects`}
              />
            }
          >
            <PlusIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="max-h-96 w-64">
            {choices.map((group) => (
              <MenuCheckboxItem
                key={group.projectKey}
                checked={group.pinned}
                disabled={!props.canPin(group)}
                onCheckedChange={(checked) => props.onSetPinned(group, checked)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ProjectFavicon project={group} className="size-4 shrink-0" />
                  <span className="truncate">{group.displayName}</span>
                </span>
              </MenuCheckboxItem>
            ))}
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}

/** Stays at the bottom edge in both states, so the way in is also the way out. */
export function CalmAllThreadsToggle(props: {
  readonly showAll: boolean;
  readonly hiddenCount: number;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <div className="sticky bottom-0 z-[1] mt-auto bg-sidebar pt-1">
      <CollapsibleSectionHeader
        data-testid="calm-all-threads-toggle"
        expanded={props.showAll}
        onClick={props.onToggle}
        accessory={
          props.hiddenCount > 0 ? (
            <span className="font-normal tabular-nums opacity-70">{props.hiddenCount}</span>
          ) : null
        }
      >
        {gt`All threads`}
      </CollapsibleSectionHeader>
    </div>
  );
}
