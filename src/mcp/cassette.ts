/**
 * Node-side MCP + postMessage cassette recording, portable JSON/JSONL
 * serialization, and deterministic offline McpConn replay with fault injection.
 */
import { readFile, writeFile } from "node:fs/promises";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  CASSETTE_FORMAT,
  CASSETTE_VERSION,
  cloneJson,
  FaultScheduler,
  mcpRequestKey,
  ReorderHoldQueue,
  type CassetteEntry,
  type CassetteFile,
  type CassetteMcpEntry,
  type CassetteMetadata,
  type CassettePostMessageEntry,
  type ExplicitFaultRule,
  type FaultConfig,
  type FaultEvent,
  type McpMethodName,
  type PostMessageDirection,
  type TimerAdapter,
} from "../cassette-types.js";
import { callToolWithId, reportToolCallId, type McpConn } from "./connect.js";

export {
  CASSETTE_FORMAT,
  CASSETTE_VERSION,
  canonicalJson,
  createPrng,
  FaultDispatcher,
  FaultScheduler,
  FaultyTransport,
  hasActiveFaults,
  mcpRequestKey,
  replayPostMessageEntries,
  VirtualTimerAdapter,
  type CassetteEntry,
  type CassetteFile,
  type CassetteMcpEntry,
  type CassetteMetadata,
  type CassettePostMessageEntry,
  type ExplicitFaultRule,
  type FaultConfig,
  type FaultContext,
  type FaultDecision,
  type FaultEvent,
  type FaultKind,
  type McpMethodName,
  type PostMessageDirection,
  type PostMessageReplayResult,
  type TimerAdapter,
} from "../cassette-types.js";

/* ----------------------------------------------------------- error types */

export class CassetteFaultError extends Error {
  readonly action: string;
  readonly method: McpMethodName;
  constructor(action: string, method: McpMethodName, detail: string) {
    super(`cassette fault (${action}) on ${method}: ${detail}`);
    this.name = "CassetteFaultError";
    this.action = action;
    this.method = method;
  }
}

export class CassetteMissError extends Error {
  readonly method: McpMethodName;
  readonly requestKey: string;
  constructor(method: McpMethodName, requestKey: string) {
    super(`cassette has no recorded response for ${method} (${requestKey})`);
    this.name = "CassetteMissError";
    this.method = method;
    this.requestKey = requestKey;
  }
}

/* ------------------------------------------------------------ validation */

const NegotiatedSchema = z.object({
  revision: z.enum(["2026-07-28", "2025-11-25"]),
  via: z.enum(["server/discover", "initialize", "stateless probe"]),
  discoverImplemented: z.boolean(),
  uiExtensionAdvertised: z.boolean().optional(),
  serverInfo: z.object({ name: z.string(), version: z.string().optional() }).optional(),
  notes: z.array(z.string()),
});

const MetadataSchema = z.object({
  serverName: z.string(),
  serverLabel: z.string(),
  transportKind: z.enum(["streamable-http", "sse", "stdio"]),
  negotiated: NegotiatedSchema,
  serverCapabilities: z.record(z.string(), z.unknown()).optional(),
  serverVersion: z.object({ name: z.string(), version: z.string().optional() }).optional(),
  toolName: z.string().optional(),
  toolArgs: z.record(z.string(), z.unknown()).optional(),
  mode: z.enum(["trusted", "strict"]).optional(),
  profile: z.string().optional(),
  recordedBy: z.string(),
});

const McpMethodSchema = z.enum([
  "tools/list",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "tools/call",
]);

const McpEntrySchema = z.object({
  seq: z.number().int().min(1),
  relMs: z.number().min(0),
  channel: z.literal("mcp"),
  method: McpMethodSchema,
  requestKey: z.string().min(1),
  params: z.unknown().optional(),
  rpcId: z.union([z.string(), z.number()]).optional(),
  outcome: z.enum(["ok", "error"]),
  result: z.unknown().optional(),
  error: z
    .object({
      message: z.string(),
      code: z.number().optional(),
      name: z.string().optional(),
    })
    .optional(),
});

const PostMessageEntrySchema = z.object({
  seq: z.number().int().min(1),
  relMs: z.number().min(0),
  channel: z.literal("postMessage"),
  dir: z.enum(["host→app", "app→host"]),
  instance: z.number().int().min(1),
  message: z.unknown(),
});

const EntrySchema = z.discriminatedUnion("channel", [McpEntrySchema, PostMessageEntrySchema]);

const CassetteFileSchema = z.object({
  format: z.literal(CASSETTE_FORMAT),
  version: z.literal(CASSETTE_VERSION),
  metadata: MetadataSchema,
  entries: z.array(EntrySchema),
});

const JsonlHeaderSchema = z.object({
  kind: z.literal("header"),
  format: z.literal(CASSETTE_FORMAT),
  version: z.literal(CASSETTE_VERSION),
  metadata: MetadataSchema,
});

const ExplicitFaultRuleSchema = z.object({
  channel: z.enum(["mcp", "postMessage"]).optional(),
  dir: z.enum(["host→app", "app→host"]).optional(),
  method: z.string().min(1).optional(),
  at: z.number().int().min(1).optional(),
  action: z.enum(["delay", "drop", "duplicate", "reorder"]),
  delayMs: z.number().min(0).optional(),
  copies: z.number().int().min(1).optional(),
  reorderBy: z.number().int().min(1).optional(),
});

export function parseFaultSchedule(raw: string, label = "fault schedule"): ExplicitFaultRule[] {
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  const parsed = z.array(ExplicitFaultRuleSchema).safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`${label} is invalid: ${detail}`);
  }
  return parsed.data;
}

/* ----------------------------------------------------- cassette I/O */

export function serializeCassette(
  cassette: CassetteFile,
  format: "json" | "jsonl" = "json",
): string {
  const ordered: CassetteFile = {
    ...cassette,
    entries: [...cassette.entries].sort((a, b) => a.seq - b.seq),
  };
  if (format === "jsonl") {
    const header = JSON.stringify({
      kind: "header",
      format: ordered.format,
      version: ordered.version,
      metadata: ordered.metadata,
    });
    const lines = [header, ...ordered.entries.map((e) => JSON.stringify(e))];
    return lines.join("\n") + "\n";
  }
  return JSON.stringify(ordered, null, 2) + "\n";
}

export function parseCassette(raw: string, label = "cassette"): CassetteFile {
  const clean = raw.replace(/^\uFEFF/, "").trim();
  if (!clean) throw new Error(`${label} is empty`);

  // Try whole-file JSON first; if that fails or starts with a JSONL header, parse line-by-line.
  try {
    const doc = JSON.parse(clean);
    if (doc && typeof doc === "object" && "entries" in doc) {
      const parsed = CassetteFileSchema.safeParse(doc);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        throw new Error(`${label} schema invalid: ${msg}`);
      }
      return {
        ...parsed.data,
        entries: [...parsed.data.entries].sort((a, b) => a.seq - b.seq),
      };
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("schema invalid")) throw e;
    // Fall through to JSONL parsing.
  }

  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error(`${label} has no records`);

  let headerJson: unknown;
  try {
    headerJson = JSON.parse(lines[0]);
  } catch (e) {
    throw new Error(`${label} line 1 is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  const header = JsonlHeaderSchema.safeParse(headerJson);
  if (!header.success) {
    const msg = header.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`${label} JSONL header invalid: ${msg}`);
  }

  const entries: CassetteEntry[] = [];
  for (let i = 1; i < lines.length; i++) {
    let row: unknown;
    try {
      row = JSON.parse(lines[i]);
    } catch (e) {
      throw new Error(`${label} line ${i + 1} is not valid JSON: ${e instanceof Error ? e.message : e}`);
    }
    const parsed = EntrySchema.safeParse(row);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((x) => `${x.path.join(".") || "(root)"}: ${x.message}`).join("; ");
      throw new Error(`${label} line ${i + 1} invalid: ${msg}`);
    }
    entries.push(parsed.data);
  }
  entries.sort((a, b) => a.seq - b.seq);
  return {
    format: CASSETTE_FORMAT,
    version: CASSETTE_VERSION,
    metadata: header.data.metadata,
    entries,
  };
}

export async function loadCassette(filePath: string): Promise<CassetteFile> {
  const raw = await readFile(filePath, "utf-8");
  return parseCassette(raw, `"${filePath}"`);
}

export async function saveCassette(filePath: string, cassette: CassetteFile): Promise<void> {
  const format = /\.(jsonl|ndjson)$/i.test(filePath) ? "jsonl" : "json";
  await writeFile(filePath, serializeCassette(cassette, format), "utf-8");
}

/* ----------------------------------------------------------- recorder */

export class CassetteRecorder {
  private seq = 0;
  private readonly entries: CassetteEntry[] = [];
  private metadata: CassetteMetadata;
  private readonly now: () => number;

  constructor(
    initialMetadata: Partial<CassetteMetadata> = {},
    clock: () => number = Date.now,
  ) {
    const start = clock();
    this.now = () => Math.max(0, Math.round(clock() - start));
    this.metadata = {
      serverName: initialMetadata.serverName ?? "unknown",
      serverLabel: initialMetadata.serverLabel ?? "unknown",
      transportKind: initialMetadata.transportKind ?? "streamable-http",
      negotiated: initialMetadata.negotiated ?? {
        revision: "2025-11-25",
        via: "initialize",
        discoverImplemented: false,
        notes: [],
      },
      recordedBy: initialMetadata.recordedBy ?? `mcp-app-debug ${typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev"}`,
      ...(initialMetadata.serverCapabilities ? { serverCapabilities: cloneJson(initialMetadata.serverCapabilities) } : {}),
      ...(initialMetadata.serverVersion ? { serverVersion: cloneJson(initialMetadata.serverVersion) } : {}),
      ...(initialMetadata.toolName ? { toolName: initialMetadata.toolName } : {}),
      ...(initialMetadata.toolArgs ? { toolArgs: cloneJson(initialMetadata.toolArgs) } : {}),
      ...(initialMetadata.mode ? { mode: initialMetadata.mode } : {}),
      ...(initialMetadata.profile ? { profile: initialMetadata.profile } : {}),
    };
  }

  setMetadata(patch: Partial<CassetteMetadata>): void {
    this.metadata = {
      ...this.metadata,
      ...cloneJson(patch),
    };
  }

  recordMcpOk(
    method: McpMethodName,
    params: unknown,
    result: unknown,
    rpcId?: string | number,
  ): CassetteMcpEntry {
    const entry: CassetteMcpEntry = {
      seq: ++this.seq,
      relMs: this.now(),
      channel: "mcp",
      method,
      requestKey: mcpRequestKey(method, params),
      ...(params !== undefined ? { params: cloneJson(params) } : {}),
      ...(rpcId !== undefined ? { rpcId } : {}),
      outcome: "ok",
      result: cloneJson(result),
    };
    this.entries.push(entry);
    return entry;
  }

  recordMcpError(
    method: McpMethodName,
    params: unknown,
    err: unknown,
    rpcId?: string | number,
  ): CassetteMcpEntry {
    const e = err as { message?: unknown; code?: unknown; name?: unknown } | null | undefined;
    const entry: CassetteMcpEntry = {
      seq: ++this.seq,
      relMs: this.now(),
      channel: "mcp",
      method,
      requestKey: mcpRequestKey(method, params),
      ...(params !== undefined ? { params: cloneJson(params) } : {}),
      ...(rpcId !== undefined ? { rpcId } : {}),
      outcome: "error",
      error: {
        message: err instanceof Error ? err.message : String(e?.message ?? err),
        ...(typeof e?.code === "number" ? { code: e.code } : {}),
        ...(typeof e?.name === "string" ? { name: e.name } : {}),
      },
    };
    this.entries.push(entry);
    return entry;
  }

  recordPostMessage(
    dir: PostMessageDirection,
    message: unknown,
    instance = 1,
  ): CassettePostMessageEntry {
    const entry: CassettePostMessageEntry = {
      seq: ++this.seq,
      relMs: this.now(),
      channel: "postMessage",
      dir,
      instance,
      message: cloneJson(message),
    };
    this.entries.push(entry);
    return entry;
  }

  toCassette(): CassetteFile {
    const m = this.metadata;
    const normalizedMeta: CassetteMetadata = {
      serverName: m.serverName,
      serverLabel: m.serverLabel,
      transportKind: m.transportKind,
      negotiated: cloneJson(m.negotiated),
      ...(m.serverCapabilities ? { serverCapabilities: cloneJson(m.serverCapabilities) } : {}),
      ...(m.serverVersion ? { serverVersion: cloneJson(m.serverVersion) } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
      ...(m.toolArgs ? { toolArgs: cloneJson(m.toolArgs) } : {}),
      ...(m.mode ? { mode: m.mode } : {}),
      ...(m.profile ? { profile: m.profile } : {}),
      recordedBy: m.recordedBy,
    };
    return {
      format: CASSETTE_FORMAT,
      version: CASSETTE_VERSION,
      metadata: normalizedMeta,
      entries: cloneJson(this.entries),
    };
  }

  async save(filePath: string): Promise<void> {
    await saveCassette(filePath, this.toCassette());
  }
}

/**
 * Wrap a live McpConn so every MCP RPC call and response/error is recorded in
 * deterministic sequence order.
 */
export function recordMcpConn(inner: McpConn, recorder: CassetteRecorder): McpConn {
  recorder.setMetadata({
    transportKind: inner.transportKind,
    negotiated: inner.negotiated,
    serverCapabilities: inner.getServerCapabilities(),
    serverVersion: inner.getServerVersion(),
  });

  const recordCall = async <T>(
    method: McpMethodName,
    params: unknown,
    invoke: () => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await invoke();
      recorder.recordMcpOk(method, params, result);
      return result;
    } catch (err) {
      recorder.recordMcpError(method, params, err);
      throw err;
    }
  };

  return {
    transportKind: inner.transportKind,
    negotiated: inner.negotiated,
    listTools: () => recordCall("tools/list", undefined, () => inner.listTools()),
    listResources: (p) => recordCall("resources/list", p, () => inner.listResources(p)),
    readResource: (p) => recordCall("resources/read", p, () => inner.readResource(p)),
    listResourceTemplates: (p) =>
      recordCall("resources/templates/list", p, () => inner.listResourceTemplates(p)),
    listPrompts: (p) => recordCall("prompts/list", p, () => inner.listPrompts(p)),
    callTool: async (p) => {
      try {
        const { result, id } = await callToolWithId(inner, p);
        if (id !== undefined) reportToolCallId(id);
        recorder.recordMcpOk("tools/call", p, result, id);
        return result;
      } catch (err) {
        recorder.recordMcpError("tools/call", p, err);
        throw err;
      }
    },
    getServerCapabilities: () => inner.getServerCapabilities(),
    getServerVersion: () => inner.getServerVersion(),
    close: () => inner.close(),
  };
}

/* ------------------------------------------------------------- replay */

export interface ReplayMcpOptions {
  faults?: FaultConfig;
  /** When true, extra calls beyond the recorded queue throw CassetteMissError instead of reusing the last recorded response. */
  strict?: boolean;
  onFault?: (event: FaultEvent) => void;
  onDuplicate?: (method: McpMethodName, params: unknown, result: unknown) => void;
  timers?: TimerAdapter;
}

export interface ReplayMcpConn extends McpConn {
  getInjectedFaults(): FaultEvent[];
  flushPending(): void;
}

const DEFAULT_TIMERS: TimerAdapter = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function reconstructError(info: NonNullable<CassetteMcpEntry["error"]>): Error {
  const err = new Error(info.message);
  if (info.name) err.name = info.name;
  if (info.code !== undefined) (err as Error & { code?: number }).code = info.code;
  return err;
}

/**
 * Create a deterministic offline McpConn backed by a recorded cassette, with
 * optional fault injection (drop, delay, duplicate, out-of-order response reorder).
 */
export function replayMcpConn(
  cassette: CassetteFile,
  opts: ReplayMcpOptions = {},
): ReplayMcpConn {
  const queues = new Map<string, CassetteMcpEntry[]>();
  const lastByKey = new Map<string, CassetteMcpEntry>();
  for (const entry of [...cassette.entries].sort((a, b) => a.seq - b.seq)) {
    if (entry.channel !== "mcp") continue;
    const list = queues.get(entry.requestKey) ?? [];
    list.push(entry);
    queues.set(entry.requestKey, list);
  }

  const scheduler = new FaultScheduler(opts.faults);
  const holdQueue = new ReorderHoldQueue<() => void>(opts.timers ?? DEFAULT_TIMERS);
  const injectedFaults: FaultEvent[] = [];
  let syntheticCallId = 1;

  const flushPending = (): void => {
    for (const release of holdQueue.drainAll()) release();
  };

  const nextEntry = (method: McpMethodName, params?: unknown): CassetteMcpEntry => {
    const key = mcpRequestKey(method, params);
    const queue = queues.get(key);
    if (queue && queue.length > 0) {
      const entry = queue.shift()!;
      lastByKey.set(key, entry);
      return entry;
    }
    if (!opts.strict) {
      const sticky = lastByKey.get(key);
      if (sticky) return sticky;
    }
    throw new CassetteMissError(method, key);
  };

  const settleEntry = <T>(entry: CassetteMcpEntry): T => {
    if (entry.outcome === "error") {
      throw reconstructError(entry.error ?? { message: `recorded ${entry.method} error` });
    }
    return cloneJson(entry.result) as T;
  };

  const replayCall = <T>(method: McpMethodName, params?: unknown): Promise<T> => {
    const ctx = { channel: "mcp" as const, method };
    const decision = scheduler.decide(ctx);
    if (decision.action !== "pass") {
      const ev = scheduler.recordEvent(ctx, decision);
      injectedFaults.push(ev);
      opts.onFault?.(ev);
    }

    if (decision.action === "drop") {
      return Promise.reject(new CassetteFaultError("drop", method, decision.reason));
    }

    let entry: CassetteMcpEntry;
    try {
      entry = nextEntry(method, params);
    } catch (e) {
      return Promise.reject(e);
    }

    if (method === "tools/call") {
      reportToolCallId(entry.rpcId ?? `cassette-${syntheticCallId++}`);
    }

    const complete = (
      resolve: (v: T) => void,
      reject: (e: unknown) => void,
      advanceHeld: boolean,
    ) => {
      try {
        const value = settleEntry<T>(entry);
        if (decision.action === "duplicate") {
          for (let i = 0; i < decision.copies; i++) {
            opts.onDuplicate?.(method, params, cloneJson(value));
          }
        }
        resolve(value);
      } catch (err) {
        reject(err);
      } finally {
        if (advanceHeld) {
          const ready = holdQueue.advanceAndPopReady();
          if (ready.length > 0) {
            queueMicrotask(() => {
              for (const release of ready) release();
            });
          }
        }
      }
    };

    if (decision.action === "delay" && decision.delayMs > 0) {
      return new Promise<T>((resolve, reject) => {
        holdQueue.scheduleOnce(() => complete(resolve, reject, true), decision.delayMs);
      });
    }

    if (decision.action === "reorder") {
      return new Promise<T>((resolve, reject) => {
        const release = () => complete(resolve, reject, false);
        holdQueue.hold(release, decision.reorderBy, decision.delayMs, (fn) => fn());
      });
    }

    return new Promise<T>((resolve, reject) => complete(resolve, reject, true));
  };

  return {
    transportKind: cassette.metadata.transportKind,
    negotiated: cloneJson(cassette.metadata.negotiated),
    listTools: () => replayCall<{ tools: Tool[] }>("tools/list"),
    listResources: (p) => replayCall<Record<string, unknown>>("resources/list", p),
    readResource: (p) =>
      replayCall<{ contents: Array<Record<string, unknown>> }>("resources/read", p),
    listResourceTemplates: (p) =>
      replayCall<Record<string, unknown>>("resources/templates/list", p),
    listPrompts: (p) => replayCall<Record<string, unknown>>("prompts/list", p),
    callTool: (p) => replayCall<Record<string, unknown>>("tools/call", p),
    getServerCapabilities: () => cloneJson(cassette.metadata.serverCapabilities),
    getServerVersion: () => cloneJson(cassette.metadata.serverVersion),
    close: async () => {
      holdQueue.dispose();
    },
    getInjectedFaults: () => cloneJson(injectedFaults),
    flushPending,
  };
}
