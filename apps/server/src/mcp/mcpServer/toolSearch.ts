import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolExposure from "../McpToolExposure.ts";
import { OWNER_CLI_TOOL_NAMES } from "./ownerCliTools.ts";
import * as ToolSearchHandlers from "../toolkits/toolSearch/handlers.ts";
import { ToolSearchToolkit } from "../toolkits/toolSearch/tools.ts";
import { withToolAnalytics } from "./toolAnalytics.ts";
import { toolkitRegistration } from "./toolkitRegistration.ts";

const CallToolPayload = Schema.Struct({
  tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeCallToolPayload = Schema.decodeUnknownOption(CallToolPayload);

const callToolError = (message: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: message }],
  });

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpToolExposure.make(
      () =>
        server.tools
          .filter(
            ({ tool }) =>
              !OWNER_CLI_TOOL_NAMES.has(tool.name) && !McpToolExposure.isMetaTool(tool.name),
          )
          .map(({ tool }) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
          })),
      () => server.notifications["notifications/tools/list_changed"]({}),
    );
  }),
);

/**
 * Proxy execution for `"proxy"` clients (Antigravity) that cannot activate newly listed tools
 * mid-turn. Runs the target tool through `McpServer.callTool` so access checks, tracing,
 * analytics, and multimedia `CallToolResult` payloads (including images) are preserved verbatim.
 */
const layerCallTool = Layer.effectDiscard(
  withToolAnalytics(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: McpToolExposure.CALL_TOOL,
          description: "Run a T3 Code tool found with find_tools by its exact name and arguments.",
          inputSchema: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Exact T3 Code tool name." },
              arguments: {
                type: "object",
                description: "Arguments matching the tool's inputSchema.",
              },
            },
            required: ["tool"],
          },
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
        }),
        annotations: Context.make(Tool.Readonly, false),
        handle: (payload) =>
          Effect.withFiber((fiber) =>
            Effect.gen(function* () {
              const scope = Context.getOption(
                fiber.context,
                McpInvocationContext.McpInvocationContext,
              );
              if (Option.isNone(scope)) {
                return callToolError("call_tool requires an authenticated T3 Code thread session.");
              }
              yield* McpInvocationContext.requireThreadScope(
                scope.value,
                McpToolExposure.CALL_TOOL,
              );
              const parsed = decodeCallToolPayload(payload);
              if (Option.isNone(parsed)) {
                return callToolError(
                  "call_tool requires `tool` (non-empty string) and optional `arguments` (object).",
                );
              }
              const { tool: toolName, arguments: toolArgs } = parsed.value;
              if (
                OWNER_CLI_TOOL_NAMES.has(toolName) ||
                McpToolExposure.isMetaTool(toolName) ||
                !server.tools.some(({ tool }) => tool.name === toolName)
              ) {
                return callToolError(
                  `Unknown T3 Code tool '${toolName}'. Call ${McpToolExposure.FIND_TOOLS} to discover available tools.`,
                );
              }
              const requestContext = yield* McpSchema.McpRequestContext;
              const client = Option.getOrElse(
                Context.getOption(fiber.context, McpSchema.McpServerClient),
                () => {
                  const clientInfo = requestContext.clientInfo ?? {
                    name: "t3-code-proxy",
                    version: "1.0.0",
                  };
                  return McpSchema.McpServerClient.of({
                    clientId: requestContext.clientId,
                    protocolVersion: "2025-11-25",
                    clientCapabilities: requestContext.clientCapabilities,
                    clientInfo,
                    initializePayload: {
                      protocolVersion: "2025-11-25",
                      capabilities: requestContext.clientCapabilities,
                      clientInfo,
                    },
                    ...(requestContext.requestMetadata === undefined
                      ? {}
                      : { requestMetadata: requestContext.requestMetadata }),
                    getClient: Effect.die(
                      "Reverse MCP client requests are not supported through call_tool.",
                    ),
                  });
                },
              );
              return yield* server.callTool({ name: toolName, arguments: toolArgs ?? {} }).pipe(
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.catch((error) =>
                  Effect.succeed(
                    callToolError(
                      typeof error.message === "string" && error.message.length > 0
                        ? error.message
                        : `Tool '${toolName}' failed.`,
                    ),
                  ),
                ),
              );
            }).pipe(
              Effect.catchTags({
                OrchestratorMcpFailure: (failure) => Effect.succeed(callToolError(failure.message)),
              }),
            ),
          ),
      });
    }),
  ),
);

/**
 * Controls `tools/list` per `MCP_TOOL_EXPOSURE_HEADER`:
 * - `"deferred"`: lists direct tools plus what the session's `tool_search` calls loaded.
 * - `"proxy"`: lists the fixed `PROXY_DIRECT_TOOLS` set (including `find_tools` and `call_tool`).
 * - all other clients: list everything except the exposure meta tools.
 */
const layerDeferredListing = McpServer.visibility(
  Effect.gen(function* () {
    const exposure = yield* McpToolExposure.McpToolExposure;
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target, headers }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      const providerSessionId = Option.getOrUndefined(scope)?.thread?.providerSessionId;
      const mode = headers[MCP_TOOL_EXPOSURE_HEADER];
      if (providerSessionId !== undefined && mode === "deferred") {
        return exposure.isListed(providerSessionId, target);
      }
      if (providerSessionId !== undefined && mode === "proxy") {
        return McpToolExposure.PROXY_DIRECT_TOOLS.has(target);
      }
      return !McpToolExposure.isMetaTool(target);
    });
  }),
  { global: true },
);

/** Outside layerTools: the clients its budget measures never list exposure meta tools. */
export const layerToolSearch = Layer.mergeAll(
  toolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer),
  layerCallTool,
  layerDeferredListing,
).pipe(Layer.provide(layerToolExposure));
