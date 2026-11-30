import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ChatThreadSets from "../../chatSession/ChatThreadSets.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerDatabase from "../../serverDatabase/ServerDatabase.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { McpClientAuthenticator } from "../McpAuthMiddleware.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { layerOwnerCliTools } from "./ownerCliTools.ts";
import { layerToolSearch } from "./toolSearch.ts";
import { layerMcpTransport } from "./transport.ts";

const environmentId = EnvironmentId.make("environment-db-tools-test");
const base = { environmentId, capabilities: new Set(["orchestration"] as const), issuedAt: 1 };
const scopes = new Map<string, McpInvocationContext.McpInvocationScope>([
  [
    "agentToken",
    {
      ...base,
      requestNamespace: "agentToken",
      thread: {
        threadId: ThreadId.make("thread-agent"),
        providerSessionId: "agentToken",
        providerInstanceId: ProviderInstanceId.make("copilot"),
      },
      client: undefined,
    },
  ],
  [
    "clientToken",
    {
      ...base,
      requestNamespace: "clientToken",
      thread: undefined,
      client: { sessionId: "client", label: "client", access: "full-access" },
    },
  ],
  [
    "ownerToken",
    {
      ...base,
      requestNamespace: "ownerToken",
      thread: undefined,
      client: { sessionId: "owner", label: "t3 owner cli", access: "full-access", ownerCli: true },
    },
  ],
]);

it.effect("shows and runs the owner CLI tools for the owner CLI alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const issued: Array<unknown> = [];
      const serverLayer = layerMcpTransport(
        Layer.mergeAll(layerOwnerCliTools, layerToolSearch),
      ).pipe(
        Layer.provide(
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            listSessions: () => Effect.succeed([]),
            issueSession: (input) => {
              issued.push(input);
              return Effect.die("issued");
            },
          }),
        ),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            list: Effect.succeed([]),
            unlink: (environmentId) => {
              issued.push(environmentId);
              return Effect.die("unlinked");
            },
          }),
        ),
        Layer.provide(Layer.mock(ChatThreadSets.ChatThreadSets)({})),
        Layer.provide(
          Layer.mock(ServerDatabase.ServerDatabase)({
            listRuns: () => Effect.succeed({ runs: [] }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === "agentToken"
                  ? (scopes.get(token) as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                scopes.get((request.headers.authorization ?? "").replace(/^Bearer /u, "")),
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = Effect.fn(function* (token: string) {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "t3-tool-exposure": "deferred",
        };
        const initialize = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        const rpc = (method: string, params: object) =>
          httpClient
            .post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((text) =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map(
                    (line) =>
                      JSON.parse(line.replace(/^data: /u, "")) as {
                        id?: number;
                        result?: {
                          tools?: ReadonlyArray<{ name: string }>;
                          structuredContent?: unknown;
                        };
                        error?: unknown;
                      },
                  )
                  .find((message) => message.id === 2)!,
              ),
            );
        return {
          listed: rpc("tools/list", {}).pipe(
            Effect.map((body) => (body.result?.tools ?? []).map((tool) => tool.name).toSorted()),
          ),
          runs: rpc("tools/call", { name: "t3_runs_list", arguments: { open: true } }),
          sessions: rpc("tools/call", { name: "t3_auth_session_list", arguments: {} }),
          issue: rpc("tools/call", {
            name: "t3_auth_session_issue",
            arguments: { scopes: ["orchestration:read"] },
          }),
          pairing: rpc("tools/call", {
            name: "t3_auth_pairing_create",
            arguments: { scopes: ["orchestration:read"] },
          }),
          links: rpc("tools/call", { name: "t3_peer_link_list", arguments: {} }),
          unlink: rpc("tools/call", {
            name: "t3_peer_link_unlink",
            arguments: { environmentId: "environment-other" },
          }),
          search: rpc("tools/call", {
            name: "tool_search",
            arguments: { query: "runs db snapshot" },
          }),
          find: rpc("tools/call", {
            name: "find_tools",
            arguments: { query: "runs db snapshot" },
          }),
          findByName: rpc("tools/call", {
            name: "find_tools",
            arguments: { names: ["t3_runs_list"] },
          }),
          proxyCall: rpc("tools/call", {
            name: "call_tool",
            arguments: { tool: "t3_runs_list", arguments: { open: true } },
          }),
        };
      });

      const owner = yield* session("ownerToken");
      expect(yield* owner.listed).toEqual([
        "t3_auth_pairing_create",
        "t3_auth_pairing_list",
        "t3_auth_pairing_revoke",
        "t3_auth_session_issue",
        "t3_auth_session_list",
        "t3_auth_session_revoke",
        "t3_db_info",
        "t3_db_snapshot",
        "t3_peer_link_create",
        "t3_peer_link_list",
        "t3_peer_link_renew",
        "t3_peer_link_unlink",
        "t3_runs_list",
      ]);
      expect((yield* owner.links).result?.structuredContent).toEqual({ links: [] });
      expect((yield* owner.runs).result?.structuredContent).toEqual({ runs: [] });
      expect((yield* owner.sessions).result?.structuredContent).toEqual({ sessions: [] });

      for (const token of ["agentToken", "clientToken"]) {
        const other = yield* session(token);
        const listed = yield* other.listed;
        expect(listed).not.toContain("t3_runs_list");
        expect(listed).not.toContain("t3_auth_session_issue");
        expect(listed).not.toContain("t3_auth_pairing_create");
        expect(listed).not.toContain("t3_peer_link_list");
        const refused = yield* other.runs;
        expect(refused.result?.structuredContent).toBeUndefined();
        expect((yield* other.sessions).result?.structuredContent).toBeUndefined();
        expect((yield* other.issue).result?.structuredContent).toBeUndefined();
        expect((yield* other.pairing).result?.structuredContent).toBeUndefined();
        expect((yield* other.links).result?.structuredContent).toBeUndefined();
        expect((yield* other.unlink).result?.structuredContent).toBeUndefined();
      }
      expect(issued).toEqual([]);
      const agent = yield* session("agentToken");
      expect((yield* agent.search).result?.structuredContent).toEqual({ tools: [] });
      expect((yield* agent.find).result?.structuredContent).toEqual({ tools: [] });
      expect((yield* agent.findByName).result?.structuredContent).toEqual({
        tools: [],
        missing: ["t3_runs_list"],
      });
      expect((yield* agent.proxyCall).result?.structuredContent).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
