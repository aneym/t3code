const HEADER_VALUE_WHITESPACE = /\s/;

export interface T3ThreadEnvironmentOptions {
  readonly taskClass?: string | undefined;
}

function normalizeHeaderValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || HEADER_VALUE_WHITESPACE.test(trimmed)) return undefined;
  return trimmed;
}

export function mergeCustomHeaders(
  existing: string | undefined,
  updates: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const normalizedUpdates = new Map<string, readonly [string, string]>();
  for (const [rawKey, rawValue] of Object.entries(updates)) {
    const key = rawKey.trim();
    const value = normalizeHeaderValue(rawValue);
    if (key.length === 0 || value === undefined) continue;
    normalizedUpdates.set(key.toLowerCase(), [key, value]);
  }
  if (normalizedUpdates.size === 0) return existing;

  const lines: Array<string> = [];
  if (existing !== undefined) {
    for (const rawLine of existing.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const colon = line.indexOf(":");
      const key = colon === -1 ? "" : line.slice(0, colon).trim().toLowerCase();
      if (key.length > 0 && normalizedUpdates.has(key)) continue;
      lines.push(line);
    }
  }
  for (const [, [key, value]] of normalizedUpdates) {
    lines.push(`${key}: ${value}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function mergeAgyGatewayHeaders(
  existing: string | undefined,
  updates: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const normalizedUpdates = new Map<string, readonly [string, string]>();
  for (const [rawKey, rawValue] of Object.entries(updates)) {
    const key = rawKey.trim();
    const value = normalizeHeaderValue(rawValue);
    if (key.length === 0 || value === undefined) continue;
    normalizedUpdates.set(key.toLowerCase(), [key, value]);
  }
  if (normalizedUpdates.size === 0) return existing;

  const trimmedExisting = existing?.trim();
  if (trimmedExisting !== undefined && trimmedExisting.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmedExisting);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const merged: Record<string, string> = {};
        for (const [rawKey, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof rawValue !== "string") continue;
          const key = rawKey.trim();
          if (key.length === 0 || normalizedUpdates.has(key.toLowerCase())) continue;
          merged[key] = rawValue;
        }
        for (const [, [key, value]] of normalizedUpdates) {
          merged[key] = value;
        }
        return JSON.stringify(merged);
      }
    } catch {
      // Fall through to header-line merging when existing is not valid JSON.
    }
  }
  return mergeCustomHeaders(existing, updates);
}

export function withT3ThreadEnvironment(
  environment: NodeJS.ProcessEnv,
  threadId: string,
  environmentId: string | undefined,
  options?: T3ThreadEnvironmentOptions,
): NodeJS.ProcessEnv {
  const normalizedThreadId = normalizeHeaderValue(threadId);
  const normalizedTaskClass = normalizeHeaderValue(options?.taskClass);
  const hasThreadId = normalizedThreadId !== undefined;
  const hasEnvironmentId = environmentId !== undefined;
  const hasTaskClass = normalizedTaskClass !== undefined;
  if (!hasThreadId && !hasEnvironmentId && !hasTaskClass) {
    return environment;
  }

  const next: NodeJS.ProcessEnv = { ...environment };
  if (hasThreadId) {
    next.T3_THREAD_ID = normalizedThreadId;
    next.AGENT_LB_THREAD = normalizedThreadId;
  }
  if (hasEnvironmentId) {
    next.T3_ENVIRONMENT_ID = environmentId;
  }
  if (hasTaskClass) {
    next.T3_TASK_CLASS = normalizedTaskClass;
    next.AGENT_LB_INTENT = normalizedTaskClass;
  }

  const headerUpdates = {
    ...(hasThreadId ? { "x-agent-lb-thread": normalizedThreadId } : {}),
    ...(hasTaskClass ? { "x-agent-lb-intent": normalizedTaskClass } : {}),
  };
  const mergedHeaders = mergeCustomHeaders(environment.ANTHROPIC_CUSTOM_HEADERS, headerUpdates);
  if (mergedHeaders !== undefined) {
    next.ANTHROPIC_CUSTOM_HEADERS = mergedHeaders;
  }
  const mergedAgyHeaders = mergeAgyGatewayHeaders(
    environment.AGY_LLM_GATEWAY_HEADERS,
    headerUpdates,
  );
  if (mergedAgyHeaders !== undefined) {
    next.AGY_LLM_GATEWAY_HEADERS = mergedAgyHeaders;
  }
  return next;
}
