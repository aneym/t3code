import { useAtomValue } from "@effect/atom-react";
import {
  AGENT_MENTION_QUERY,
  sortAgentMentions,
  type EnvironmentAgentMention,
} from "@t3tools/client-runtime/state/agent-mentions";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../../state/orchestration";

export interface AgentMentionsState {
  readonly mentions: ReadonlyArray<EnvironmentAgentMention>;
  readonly isLoading: boolean;
  /** Machines whose mentions could not be read. */
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

const agentMentionsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get): AgentMentionsState => {
    const mentions: EnvironmentAgentMention[] = [];
    const failedEnvironmentIds: EnvironmentId[] = [];
    let isLoading = false;
    for (const environmentId of JSON.parse(environmentIdsKey) as EnvironmentId[]) {
      const result = get(
        orchestrationEnvironment.agentMentions({
          environmentId,
          input: { query: AGENT_MENTION_QUERY },
        }),
      );
      const threads = AsyncResult.getOrElse(result, () => null);
      if (AsyncResult.isFailure(result)) failedEnvironmentIds.push(environmentId);
      else if (threads === null) isLoading = true;
      for (const thread of threads ?? [])
        for (const mention of thread.entries.values())
          if (mention !== null) mentions.push({ ...mention, environmentId });
    }
    return { mentions: sortAgentMentions(mentions), isLoading, failedEnvironmentIds };
  }).pipe(Atom.withLabel(`web:agent-mentions:${environmentIdsKey}`)),
);

export function useAgentMentions(environmentIds: ReadonlyArray<EnvironmentId>): AgentMentionsState {
  return useAtomValue(agentMentionsAtom(JSON.stringify(environmentIds.toSorted())));
}
