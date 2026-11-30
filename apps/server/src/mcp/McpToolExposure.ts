import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const FIND_TOOLS = "find_tools";
export const CALL_TOOL = "call_tool";

const META_TOOLS: ReadonlySet<string> = new Set([TOOL_SEARCH, FIND_TOOLS, CALL_TOOL]);

export const isMetaTool = (name: string) => META_TOOLS.has(name);

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

/**
 * Fixed tool set listed to `"proxy"` clients (Antigravity) that snapshot tool declarations only
 * at turn start and drop the largest MCP tools when total customizations exceed 20,000 tokens.
 * Every remaining T3 Code tool is discovered via `find_tools` and executed via `call_tool`.
 */
export const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "task_outcome",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_launch",
  "t3_queue",
  "schedule_task",
  "request_secret",
  "html_preview",
  "html_render",
  "link_pull_request",
  "link_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  FIND_TOOLS,
  CALL_TOOL,
]);

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
}

export interface DescribedTool extends ListedTool {
  readonly inputSchema: unknown;
}

export interface FindToolsResult {
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly inputSchema?: unknown;
  }>;
  readonly missing?: ReadonlyArray<string>;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    /** Looks up tools and schemas for proxy clients without mutating `tools/list`. */
    readonly find: (input: {
      readonly query?: string | undefined;
      readonly names?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<FindToolsResult>;
    readonly isListed: (providerSessionId: string, tool: string) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<DescribedTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  const discoverable = () => tools().filter((tool) => !META_TOOLS.has(tool.name));
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query) {
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      const found = discoverable()
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map(({ tool }) => ({ name: tool.name, description: tool.description }));
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    find: Effect.fn("McpToolExposure.find")(({ query, names }) =>
      Effect.sync(() => {
        const available = discoverable();
        if (names !== undefined && names.length > 0) {
          const byName = new Map(available.map((tool) => [tool.name, tool]));
          const found: Array<DescribedTool> = [];
          const missing: Array<string> = [];
          const seen = new Set<string>();
          for (const rawName of names) {
            const name = rawName.trim();
            if (name.length === 0 || seen.has(name)) continue;
            seen.add(name);
            const match = byName.get(name);
            if (match === undefined) missing.push(name);
            else found.push(match);
          }
          return {
            tools: found,
            ...(missing.length === 0 ? {} : { missing }),
          };
        }
        const terms = (query ?? "")
          .toLowerCase()
          .split(/[^a-z0-9_]+/u)
          .filter(Boolean);
        if (terms.length === 0) {
          return {
            tools: available
              .map(({ name, description }) => ({ name, description }))
              .toSorted((a, b) => a.name.localeCompare(b.name)),
          };
        }
        return {
          tools: available
            .map((tool) => ({ tool, score: score(tool, terms) }))
            .filter((match) => match.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_RESULTS)
            .map((match) => match.tool),
        };
      }),
    ),
    isListed: (providerSessionId, tool) =>
      DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
