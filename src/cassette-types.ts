/**
 * Browser-safe cassette schema types, canonical serialization, deterministic PRNG,
 * and postMessage/stream fault injection primitives.
 *
 * Kept free of Node built-ins so both the Node CLI/harness and the browser-side
 * host page (`src/web/host-page.ts`) can share the exact same fault engine.
 */
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import type { NegotiatedInfo } from "./types.js";

export const CASSETTE_FORMAT = "mcp-app-debug-cassette";
export const CASSETTE_VERSION = 1;

export type McpMethodName =
  | "tools/list"
  | "resources/list"
  | "resources/read"
  | "resources/templates/list"
  | "prompts/list"
  | "tools/call";

export type PostMessageDirection = "host→app" | "app→host";

export interface CassetteMetadata {
  serverName: string;
  serverLabel: string;
  transportKind: "streamable-http" | "sse" | "stdio";
  negotiated: NegotiatedInfo;
  serverCapabilities?: Record<string, unknown>;
  serverVersion?: { name: string; version?: string };
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  mode?: "trusted" | "strict";
  profile?: string;
  recordedBy: string;
}

export interface CassetteMcpEntry {
  seq: number;
  relMs: number;
  channel: "mcp";
  method: McpMethodName;
  requestKey: string;
  params?: unknown;
  rpcId?: string | number;
  outcome: "ok" | "error";
  result?: unknown;
  error?: { message: string; code?: number; name?: string };
}

export interface CassettePostMessageEntry {
  seq: number;
  relMs: number;
  channel: "postMessage";
  dir: PostMessageDirection;
  instance: number;
  message: unknown;
}

export type CassetteEntry = CassetteMcpEntry | CassettePostMessageEntry;

export interface CassetteFile {
  format: typeof CASSETTE_FORMAT;
  version: typeof CASSETTE_VERSION;
  metadata: CassetteMetadata;
  entries: CassetteEntry[];
}

/* ----------------------------------------------------- canonical encoding */

/**
 * Deterministic JSON stringification with recursively sorted object keys.
 * Ensures request matching and cassette diffs are stable regardless of JS
 * property insertion order.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalizeValue(v);
  }
  return out;
}

export function mcpRequestKey(method: McpMethodName, params?: unknown): string {
  return params === undefined ? canonicalJson({ method }) : canonicalJson({ method, params });
}

export function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/* ----------------------------------------------------- deterministic PRNG */

/**
 * Mulberry32 deterministic 32-bit PRNG returning floats in [0, 1).
 * Fast, portable, and identical across Node and Chromium.
 */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* -------------------------------------------------------- fault injection */

export type FaultKind = "delay" | "drop" | "duplicate" | "reorder";

export interface ExplicitFaultRule {
  /** Channel to match; defaults to matching both channels. */
  channel?: "mcp" | "postMessage";
  /** Direction filter for postMessage frames. */
  dir?: PostMessageDirection;
  /** Exact method name or prefix with trailing "*" (e.g. "ui/notifications/*"). */
  method?: string;
  /** 1-based occurrence index among matching frames. Omit to match every occurrence. */
  at?: number;
  action: FaultKind;
  /** Delay in ms (for delay, duplicate spacing, or reorder fallback flush). */
  delayMs?: number;
  /** Number of extra duplicate copies to emit when action is "duplicate" (default 1). */
  copies?: number;
  /** Hold frame until this many subsequent frames on the same lane pass (default 1). */
  reorderBy?: number;
}

export interface FaultConfig {
  /** Deterministic PRNG seed for probabilistic faults. */
  seed?: number;
  /** Probability [0, 1] of dropping an item. */
  dropRate?: number;
  /** Probability [0, 1] of duplicating an item. */
  duplicateRate?: number;
  /** Probability [0, 1] of reordering an item behind subsequent items. */
  reorderRate?: number;
  /** Probability [0, 1] of delaying an item. */
  delayRate?: number;
  /** Maximum delay in ms for seeded delay/reorder fallback (default 50). */
  maxDelayMs?: number;
  /** Number of subsequent frames to reorder behind for seeded reorder (default 1). */
  reorderWindow?: number;
  /** Explicit deterministic rules evaluated before probabilistic rates. */
  schedule?: ExplicitFaultRule[];
}

export interface FaultContext {
  channel: "mcp" | "postMessage";
  dir?: PostMessageDirection;
  method?: string;
  instance?: number;
}

export type FaultDecision =
  | { action: "pass" }
  | { action: "drop"; reason: string }
  | { action: "delay"; delayMs: number; reason: string }
  | { action: "duplicate"; copies: number; delayMs: number; reason: string }
  | { action: "reorder"; reorderBy: number; delayMs: number; reason: string };

export interface FaultEvent {
  seq: number;
  channel: "mcp" | "postMessage";
  dir?: PostMessageDirection;
  method?: string;
  instance?: number;
  action: FaultKind;
  detail: string;
}

export function hasActiveFaults(config?: FaultConfig): boolean {
  if (!config) return false;
  if (config.schedule && config.schedule.length > 0) return true;
  return (
    (config.dropRate ?? 0) > 0 ||
    (config.duplicateRate ?? 0) > 0 ||
    (config.reorderRate ?? 0) > 0 ||
    (config.delayRate ?? 0) > 0
  );
}

function methodMatches(pattern: string | undefined, method: string | undefined): boolean {
  if (pattern === undefined) return true;
  if (method === undefined) return false;
  if (pattern.endsWith("*")) return method.startsWith(pattern.slice(0, -1));
  return method === pattern;
}

function ruleMatches(rule: ExplicitFaultRule, ctx: FaultContext): boolean {
  if (rule.channel !== undefined && rule.channel !== ctx.channel) return false;
  if (rule.dir !== undefined && rule.dir !== ctx.dir) return false;
  return methodMatches(rule.method, ctx.method);
}

/**
 * Deterministic fault decision engine.
 *
 * Explicit schedule rules are checked first (with per-rule match counters so
 * `at: 2` deterministically targets the 2nd frame matching that rule). If no
 * rule matches, seeded probabilistic rates are sampled in fixed order:
 * drop -> duplicate -> reorder -> delay.
 */
export class FaultScheduler {
  private readonly rng: () => number;
  private readonly ruleHits: number[];
  private readonly maxDelayMs: number;
  private readonly reorderWindow: number;
  private eventSeq = 0;

  constructor(private readonly config: FaultConfig = {}) {
    this.rng = createPrng(config.seed ?? 1);
    this.ruleHits = (config.schedule ?? []).map(() => 0);
    this.maxDelayMs = Math.max(0, config.maxDelayMs ?? 50);
    this.reorderWindow = Math.max(1, config.reorderWindow ?? 1);
  }

  decide(ctx: FaultContext): FaultDecision {
    const rules = this.config.schedule ?? [];
    let matched: FaultDecision | undefined;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!ruleMatches(rule, ctx)) continue;
      this.ruleHits[i]++;
      if (matched === undefined && (rule.at === undefined || this.ruleHits[i] === rule.at)) {
        matched = this.decisionFromRule(rule, i);
      }
    }
    if (matched !== undefined) return matched;

    const dropRate = this.config.dropRate ?? 0;
    const duplicateRate = this.config.duplicateRate ?? 0;
    const reorderRate = this.config.reorderRate ?? 0;
    const delayRate = this.config.delayRate ?? 0;
    if (dropRate <= 0 && duplicateRate <= 0 && reorderRate <= 0 && delayRate <= 0) {
      return { action: "pass" };
    }

    const roll = this.rng();
    let cursor = dropRate;
    if (roll < cursor) {
      return { action: "drop", reason: `seed=${this.config.seed ?? 1} drop` };
    }
    cursor += duplicateRate;
    if (roll < cursor) {
      const delayMs = this.maxDelayMs > 0 ? Math.floor(this.rng() * (this.maxDelayMs + 1)) : 0;
      return {
        action: "duplicate",
        copies: 1,
        delayMs,
        reason: `seed=${this.config.seed ?? 1} duplicate (+1, ${delayMs}ms)`,
      };
    }
    cursor += reorderRate;
    if (roll < cursor) {
      const reorderBy = 1 + Math.floor(this.rng() * this.reorderWindow);
      const delayMs = Math.max(10, this.maxDelayMs);
      return {
        action: "reorder",
        reorderBy,
        delayMs,
        reason: `seed=${this.config.seed ?? 1} reorder (by ${reorderBy})`,
      };
    }
    cursor += delayRate;
    if (roll < cursor) {
      const delayMs = Math.max(1, Math.ceil(this.rng() * Math.max(1, this.maxDelayMs)));
      return {
        action: "delay",
        delayMs,
        reason: `seed=${this.config.seed ?? 1} delay (${delayMs}ms)`,
      };
    }
    return { action: "pass" };
  }

  recordEvent(ctx: FaultContext, decision: Exclude<FaultDecision, { action: "pass" }>): FaultEvent {
    this.eventSeq++;
    return {
      seq: this.eventSeq,
      channel: ctx.channel,
      ...(ctx.dir ? { dir: ctx.dir } : {}),
      ...(ctx.method ? { method: ctx.method } : {}),
      ...(ctx.instance !== undefined ? { instance: ctx.instance } : {}),
      action: decision.action,
      detail: decision.reason,
    };
  }

  private decisionFromRule(rule: ExplicitFaultRule, index: number): FaultDecision {
    const tag = `rule#${index + 1}`;
    switch (rule.action) {
      case "drop":
        return { action: "drop", reason: `${tag} drop` };
      case "delay": {
        const delayMs = Math.max(0, rule.delayMs ?? this.maxDelayMs);
        return { action: "delay", delayMs, reason: `${tag} delay (${delayMs}ms)` };
      }
      case "duplicate": {
        const copies = Math.max(1, rule.copies ?? 1);
        const delayMs = Math.max(0, rule.delayMs ?? 0);
        return {
          action: "duplicate",
          copies,
          delayMs,
          reason: `${tag} duplicate (+${copies}, ${delayMs}ms)`,
        };
      }
      case "reorder": {
        const reorderBy = Math.max(1, rule.reorderBy ?? this.reorderWindow);
        const delayMs = Math.max(0, rule.delayMs ?? Math.max(25, this.maxDelayMs));
        return {
          action: "reorder",
          reorderBy,
          delayMs,
          reason: `${tag} reorder (by ${reorderBy})`,
        };
      }
    }
  }
}

/* ----------------------------------------------------- fault dispatcher */

export interface TimerAdapter {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const DEFAULT_TIMERS: TimerAdapter = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Deterministic virtual-clock timer adapter for offline replay and unit tests.
 * Fires scheduled callbacks in exact (dueMs, id) order without real sleeping.
 */
export class VirtualTimerAdapter implements TimerAdapter {
  private nowMs = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, { dueMs: number; fn: () => void }>();

  get currentMs(): number {
    return this.nowMs;
  }

  set(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { dueMs: this.nowMs + Math.max(0, ms), fn });
    return id;
  }

  clear(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  advanceTo(targetMs: number): void {
    while (true) {
      const next = this.pickNext(targetMs);
      if (!next) break;
      this.nowMs = next.dueMs;
      this.tasks.delete(next.id);
      next.fn();
    }
    if (Number.isFinite(targetMs) && targetMs > this.nowMs) this.nowMs = targetMs;
  }

  drainAll(): void {
    this.advanceTo(Infinity);
  }

  private pickNext(maxDueMs: number): { id: number; dueMs: number; fn: () => void } | undefined {
    let best: { id: number; dueMs: number; fn: () => void } | undefined;
    for (const [id, task] of this.tasks) {
      if (task.dueMs > maxDueMs) continue;
      if (!best || task.dueMs < best.dueMs || (task.dueMs === best.dueMs && id < best.id)) {
        best = { id, dueMs: task.dueMs, fn: task.fn };
      }
    }
    return best;
  }
}

interface HeldReorderItem<T> {
  item: T;
  remaining: number;
  timer?: unknown;
}

/**
 * Shared reorder hold queue with bounded fallback timers. Used by both
 * `FaultDispatcher` (postMessage lanes) and `replayMcpConn` (MCP RPC lane).
 */
export class ReorderHoldQueue<T> {
  private readonly held: HeldReorderItem<T>[] = [];
  private readonly pendingTimers = new Set<unknown>();

  constructor(private readonly timers: TimerAdapter = DEFAULT_TIMERS) {}

  scheduleOnce(fn: () => void, ms: number): unknown {
    const handle = this.timers.set(() => {
      this.pendingTimers.delete(handle);
      fn();
    }, ms);
    this.pendingTimers.add(handle);
    return handle;
  }

  hold(item: T, reorderBy: number, fallbackMs: number, onFallback: (item: T) => void): void {
    const entry: HeldReorderItem<T> = { item, remaining: reorderBy };
    if (fallbackMs > 0) {
      entry.timer = this.scheduleOnce(() => {
        const idx = this.held.indexOf(entry);
        if (idx !== -1) {
          this.held.splice(idx, 1);
          onFallback(entry.item);
        }
      }, fallbackMs);
    }
    this.held.push(entry);
  }

  advanceAndPopReady(): T[] {
    const ready: T[] = [];
    for (let i = this.held.length - 1; i >= 0; i--) {
      this.held[i].remaining--;
      if (this.held[i].remaining <= 0) {
        const entry = this.held.splice(i, 1)[0];
        this.clearEntryTimer(entry);
        ready.unshift(entry.item);
      }
    }
    return ready;
  }

  drainAll(): T[] {
    const items: T[] = [];
    while (this.held.length > 0) {
      const entry = this.held.shift()!;
      this.clearEntryTimer(entry);
      items.push(entry.item);
    }
    return items;
  }

  dispose(): void {
    for (const h of this.pendingTimers) this.timers.clear(h);
    this.pendingTimers.clear();
    this.held.length = 0;
  }

  private clearEntryTimer(entry: HeldReorderItem<T>): void {
    if (entry.timer !== undefined) {
      this.timers.clear(entry.timer);
      this.pendingTimers.delete(entry.timer);
    }
  }
}

/**
 * Stateful lane dispatcher that enforces deterministic drop, delay, duplicate,
 * and out-of-order reorder delivery on a sequence of items.
 */
export class FaultDispatcher<T> {
  private readonly queue: ReorderHoldQueue<T>;

  constructor(
    private readonly scheduler: FaultScheduler,
    private readonly deliver: (item: T) => void | Promise<void>,
    private readonly clone: (item: T) => T = cloneJson,
    private readonly onFault?: (event: FaultEvent) => void,
    timers: TimerAdapter = DEFAULT_TIMERS,
  ) {
    this.queue = new ReorderHoldQueue<T>(timers);
  }

  /**
   * Submit one item to the lane. Returns once any immediate delivery steps
   * triggered by this item have been dispatched (delayed/held items complete
   * asynchronously or on `flush()`).
   */
  async submit(item: T, ctx: FaultContext): Promise<FaultDecision> {
    const decision = this.scheduler.decide(ctx);
    if (decision.action !== "pass") {
      this.onFault?.(this.scheduler.recordEvent(ctx, decision));
    }

    switch (decision.action) {
      case "drop":
        return decision;

      case "pass":
        await this.deliverAndAdvance(item);
        return decision;

      case "delay":
        if (decision.delayMs <= 0) {
          await this.deliverAndAdvance(item);
        } else {
          this.queue.scheduleOnce(() => {
            void this.deliverAndAdvance(item);
          }, decision.delayMs);
        }
        return decision;

      case "duplicate":
        await this.deliverAndAdvance(item);
        for (let i = 0; i < decision.copies; i++) {
          const copy = this.clone(item);
          if (decision.delayMs <= 0) {
            await this.deliverAndAdvance(copy);
          } else {
            this.queue.scheduleOnce(() => {
              void this.deliverAndAdvance(copy);
            }, decision.delayMs * (i + 1));
          }
        }
        return decision;

      case "reorder":
        this.queue.hold(item, decision.reorderBy, decision.delayMs, (heldItem) => {
          void this.deliver(heldItem);
        });
        return decision;
    }
  }

  /** Flush all held reorder items immediately in FIFO order. */
  async flush(): Promise<void> {
    for (const item of this.queue.drainAll()) {
      await this.deliver(item);
    }
  }

  /** Cancel pending timers without delivering further items. */
  dispose(): void {
    this.queue.dispose();
  }

  private async deliverAndAdvance(item: T): Promise<void> {
    await this.deliver(item);
    for (const ready of this.queue.advanceAndPopReady()) {
      await this.deliver(ready);
    }
  }
}

/* ---------------------------------------------- postMessage fault wrapper */

export interface FaultyTransportOptions {
  instance?: number;
  onFault?: (event: FaultEvent) => void;
  onDelivered?: (dir: PostMessageDirection, message: JSONRPCMessage) => void;
  timers?: TimerAdapter;
}

function rpcMethodOf(message: unknown): string | undefined {
  if (message && typeof message === "object" && "method" in message) {
    const m = (message as { method?: unknown }).method;
    return typeof m === "string" ? m : undefined;
  }
  return undefined;
}

/**
 * Transport wrapper that applies deterministic fault injection (drop, delay,
 * duplicate, out-of-order reorder) independently on host->app and app->host
 * postMessage lanes.
 */
export class FaultyTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: unknown) => void;
  sessionId?: string;
  setProtocolVersion?: (version: string) => void;

  private readonly scheduler: FaultScheduler;
  private readonly outgoing: FaultDispatcher<JSONRPCMessage>;
  private readonly incoming: FaultDispatcher<{ message: JSONRPCMessage; extra?: unknown }>;
  private readonly instance: number;

  constructor(
    private readonly inner: Transport,
    config: FaultConfig = {},
    private readonly opts: FaultyTransportOptions = {},
  ) {
    this.instance = opts.instance ?? 1;
    this.scheduler = new FaultScheduler(config);
    this.outgoing = new FaultDispatcher<JSONRPCMessage>(
      this.scheduler,
      async (msg) => {
        this.opts.onDelivered?.("host→app", msg);
        await this.inner.send(msg);
      },
      cloneJson,
      opts.onFault,
      opts.timers,
    );
    this.incoming = new FaultDispatcher<{ message: JSONRPCMessage; extra?: unknown }>(
      this.scheduler,
      (payload) => {
        this.opts.onDelivered?.("app→host", payload.message);
        this.onmessage?.(payload.message, payload.extra);
      },
      (payload) => ({ message: cloneJson(payload.message), extra: payload.extra }),
      opts.onFault,
      opts.timers,
    );
  }

  async start(): Promise<void> {
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = (err: Error) => this.onerror?.(err);
    this.inner.onmessage = (message: JSONRPCMessage, extra?: unknown) => {
      void this.incoming.submit(
        { message, extra },
        {
          channel: "postMessage",
          dir: "app→host",
          method: rpcMethodOf(message),
          instance: this.instance,
        },
      );
    };
    await this.inner.start();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.outgoing.submit(message, {
      channel: "postMessage",
      dir: "host→app",
      method: rpcMethodOf(message),
      instance: this.instance,
    });
  }

  async flush(): Promise<void> {
    await this.outgoing.flush();
    await this.incoming.flush();
  }

  async close(): Promise<void> {
    this.outgoing.dispose();
    this.incoming.dispose();
    await this.inner.close();
  }
}

/* ------------------------------------------- offline postMessage playback */

export interface PostMessageReplayResult {
  delivered: CassettePostMessageEntry[];
  faults: FaultEvent[];
}

/**
 * Deterministically replay recorded postMessage cassette entries through the
 * fault injection engine into an optional sink callback.
 */
export async function replayPostMessageEntries(
  entries: readonly CassettePostMessageEntry[],
  faultConfig: FaultConfig = {},
  sink?: (entry: CassettePostMessageEntry) => void | Promise<void>,
): Promise<PostMessageReplayResult> {
  const delivered: CassettePostMessageEntry[] = [];
  const faults: FaultEvent[] = [];
  const scheduler = new FaultScheduler(faultConfig);
  const timers = new VirtualTimerAdapter();
  const pendingDeliveries: Promise<void>[] = [];
  const deliver = (entry: CassettePostMessageEntry) => {
    const copy = cloneJson(entry);
    delivered.push(copy);
    if (sink) {
      const res = sink(copy);
      if (res) pendingDeliveries.push(res);
    }
  };
  const hostToApp = new FaultDispatcher<CassettePostMessageEntry>(
    scheduler,
    deliver,
    cloneJson,
    (ev) => faults.push(ev),
    timers,
  );
  const appToHost = new FaultDispatcher<CassettePostMessageEntry>(
    scheduler,
    deliver,
    cloneJson,
    (ev) => faults.push(ev),
    timers,
  );

  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  for (const entry of ordered) {
    if (entry.relMs > timers.currentMs) timers.advanceTo(entry.relMs);
    const lane = entry.dir === "host→app" ? hostToApp : appToHost;
    await lane.submit(entry, {
      channel: "postMessage",
      dir: entry.dir,
      method: rpcMethodOf(entry.message),
      instance: entry.instance,
    });
  }
  timers.drainAll();
  await hostToApp.flush();
  await appToHost.flush();
  await Promise.all(pendingDeliveries);
  return { delivered, faults };
}
