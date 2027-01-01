/**
 * Browser-side debug host page.
 *
 * Mounts the MCP App exactly like the official ext-apps basic-host does
 * (AppBridge + PostMessageTransport + double-iframe sandbox), and renders a
 * side panel showing every postMessage exchange in real time.
 *
 * The MCP server client lives in Node; this page reaches it through the
 * Playwright-exposed `__mcpProxy` binding (manual-handler AppBridge mode,
 * documented in the SDK).
 */
import {
  AppBridge,
  PostMessageTransport,
  buildAllowAttribute,
  getPreferredDisplayMode,
  getViewDisplayModes,
  type McpUiDisplayMode,
  type McpUiHostContext,
  type McpUiResourceMeta,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import {
  FaultyTransport,
  hasActiveFaults,
  type FaultConfig,
  type FaultEvent,
  type PostMessageDirection,
} from "../cassette-types.js";
import type { CheckResult, HarnessConfig, LogEntry } from "../types.js";
import { truncatePayload } from "../types.js";

declare global {
  interface Window {
    __mcpProxy: (op: string, params: unknown) => Promise<never>;
    __mcpLog: (entry: LogEntry) => void;
    __mcpCassetteFrame?: (frame: {
      dir: PostMessageDirection;
      instance: number;
      message: unknown;
    }) => void;
    __appendLog: (entry: LogEntry) => void;
    __setChecks: (checks: CheckResult[], done: boolean) => void;
    __mcpRemount?: () => Promise<void>;
  }
}

const DEFAULT_VIEW_STATE_MAX_BYTES = 65536;
const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

const epoch = Date.now();
const now = () => Date.now() - epoch;

/* ---------------------------------------------------------------- panel UI */

const CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0d1117; color: #e6edf3;
    font: 13px/1.45 "Segoe UI", system-ui, sans-serif; height: 100vh;
    display: flex; flex-direction: column; overflow: hidden; }
  header { padding: 10px 16px 8px; border-bottom: 1px solid #21262d;
    display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap; }
  header h1 { font-size: 15px; margin: 0; color: #58a6ff; font-weight: 600; }
  header .meta { color: #8b949e; font-size: 12px; }
  header .meta b { color: #e6edf3; font-weight: 600; }
  .badge { padding: 1px 8px; border-radius: 10px; font-size: 11px; font-weight: 600; }
  .badge.trusted { background: #1f6feb33; color: #58a6ff; }
  .badge.strict { background: #f8514933; color: #f85149; }
  #btn-remount { margin-left: auto; background: #161b22; color: #e6edf3;
    border: 1px solid #30363d; border-radius: 6px; padding: 3px 10px;
    font: 12px/1.3 "Segoe UI", system-ui, sans-serif; cursor: pointer; }
  #btn-remount:hover:not(:disabled) { background: #21262d; border-color: #8b949e; }
  #btn-remount:disabled { opacity: 0.5; cursor: default; }
  #checks { display: flex; gap: 8px; padding: 8px 16px; border-bottom: 1px solid #21262d;
    flex-wrap: wrap; }
  .chip { display: flex; align-items: center; gap: 6px; padding: 3px 10px;
    border-radius: 12px; font-size: 12px; background: #161b22; border: 1px solid #30363d;
    cursor: default; }
  .chip .dot { width: 8px; height: 8px; border-radius: 50%; background: #d29922; }
  .chip.pass .dot { background: #3fb950; }
  .chip.fail .dot { background: #f85149; }
  .chip.info .dot { background: #58a6ff; }
  .chip.skip .dot { background: #6e7681; }
  .chip.pass { border-color: #3fb95055; }
  .chip.fail { border-color: #f8514955; }
  .chip.info { border-color: #58a6ff55; }
  .chip.skip { color: #8b949e; }
  main { flex: 1; display: grid; grid-template-columns: 1fr 460px; min-height: 0; }
  #appcard { padding: 16px; overflow: auto; display: flex; flex-direction: column; }
  #appcard .cardlabel { color: #8b949e; font-size: 11px; text-transform: uppercase;
    letter-spacing: .08em; margin-bottom: 8px; }
  #frameholder { background: #ffffff; border: 1px solid #30363d; border-radius: 8px;
    overflow: hidden; flex: 1; min-height: 320px; display: flex; }
  #frameholder iframe { border: none; width: 100%; flex: 1; background: #fff; }
  #appmsg { color: #f85149; padding: 12px; font-size: 13px; white-space: pre-wrap; }
  #logpanel { border-left: 1px solid #21262d; display: flex; flex-direction: column;
    min-height: 0; background: #0b0e13; }
  #logheader { padding: 8px 14px; font-size: 11px; text-transform: uppercase;
    letter-spacing: .08em; color: #8b949e; border-bottom: 1px solid #21262d;
    display: flex; justify-content: space-between; }
  #logrows { flex: 1; overflow-y: auto; padding: 6px 0; font-family: Consolas, monospace;
    font-size: 11.5px; }
  .row { padding: 3px 14px; border-left: 3px solid transparent; word-break: break-all; }
  .row:hover { background: #161b22; }
  .row .ts { color: #6e7681; margin-right: 6px; }
  .row .arrow { font-weight: 700; margin-right: 6px; }
  .row .kind { color: #6e7681; font-size: 10px; margin-right: 6px; }
  .row .method { font-weight: 600; }
  .row .payload { color: #8b949e; }
  .row.host-app { border-left-color: #58a6ff; } .row.host-app .arrow,
  .row.host-app .method { color: #58a6ff; }
  .row.app-host { border-left-color: #3fb950; } .row.app-host .arrow,
  .row.app-host .method { color: #3fb950; }
  .row.server { border-left-color: #8b949e55; } .row.server .arrow,
  .row.server .method { color: #d2a8ff; }
  .row.event .method { color: #d29922; }
  .row.error { border-left-color: #f85149; } .row.error .arrow,
  .row.error .method, .row.error .payload { color: #f85149; }
`;

const CHECK_TITLES: Array<[string, string]> = [
  ["resource-uri", "ui:// resource"],
  ["csp", "CSP"],
  ["ui-domain", "ui.domain"],
  ["ui-initialize", "ui/initialize"],
  ["ui-ready", "ui/ready"],
  ["tool-call", "app tools/call"],
  ["protocol-revision", "protocol"],
  ["ui-metadata-v220", "v2.2.0 meta"],
];

/** Chips 8-10 exist only when a profile is active. */
const PROFILE_CHECK_TITLES: Array<[string, string]> = [
  ["tool-result-redelivery", "redelivery"],
  ["multi-instance-isolation", "2 instances"],
  ["external-navigation", "external nav"],
];

/** Chip 11 exists only when a tool-name rewrite is active. */
const AGGREGATOR_CHECK_TITLE: [string, string] = ["aggregator-safe-tool-names", "tool names"];

/** Chip 12 exists only when a profile is active — it probes that profile's CSP. */
const CSP_PROBE_CHECK_TITLE: [string, string] = ["resource-csp-effective", "CSP origins"];

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

function buildPanel(config: HarnessConfig): void {
  document.head.appendChild(el("style", {}, CSS.trim()) as HTMLStyleElement);
  document.title = `mcp-app-debug — ${config.toolName}`;

  const header = el("header");
  header.appendChild(el("h1", {}, "mcp-app-debug"));
  const meta = el("span", { class: "meta" });
  meta.innerHTML = `server <b></b> · tool <b></b>`;
  const bolds = meta.querySelectorAll("b");
  bolds[0].textContent = `${config.serverName} (${config.serverUrl})`;
  bolds[1].textContent = config.toolName;
  header.appendChild(meta);
  const badge = el("span", { class: `badge ${config.mode}` }, `mode: ${config.mode}`);
  if (config.modeNote) badge.title = config.modeNote;
  header.appendChild(badge);
  if (config.profile) {
    header.appendChild(
      el("span", { class: "badge trusted" }, `profile: ${config.profile.name}`),
    );
  }
  if (config.resource.html) {
    const remountBtn = el(
      "button",
      { id: "btn-remount", type: "button", title: "Unmount and remount instance #1 carrying saved viewState" },
      "Remount",
    );
    header.appendChild(remountBtn);
  }
  document.body.appendChild(header);

  const checks = el("div", { id: "checks" });
  const chipList = [
    ...CHECK_TITLES,
    ...(config.profile ? PROFILE_CHECK_TITLES : []),
    ...(config.aggregatorPrefix ? [AGGREGATOR_CHECK_TITLE] : []),
    ...(config.profile ? [CSP_PROBE_CHECK_TITLE] : []),
  ];
  for (const [id, label] of chipList) {
    const chip = el("div", { class: "chip", id: `chip-${id}`, title: "pending…" });
    chip.appendChild(el("span", { class: "dot" }));
    chip.appendChild(el("span", {}, label));
    checks.appendChild(chip);
  }
  document.body.appendChild(checks);

  const main = el("main");
  const card = el("section", { id: "appcard" });
  card.appendChild(el("div", { class: "cardlabel" }, "MCP App (sandboxed iframe)"));
  card.appendChild(el("div", { id: "frameholder" }));
  main.appendChild(card);

  const panel = el("aside", { id: "logpanel" });
  const logHeader = el("div", { id: "logheader" });
  logHeader.appendChild(el("span", {}, "Protocol log"));
  logHeader.appendChild(el("span", { id: "logcount" }, "0 messages"));
  panel.appendChild(logHeader);
  panel.appendChild(el("div", { id: "logrows" }));
  main.appendChild(panel);
  document.body.appendChild(main);
}

let rowCount = 0;
const DIR_CLASS: Record<string, string> = {
  "host→app": "host-app",
  "app→host": "app-host",
  server: "server",
  event: "event",
  error: "error",
};
const DIR_ARROW: Record<string, string> = {
  "host→app": "→",
  "app→host": "←",
  server: "◆",
  event: "•",
  error: "✖",
};

function appendRow(entry: LogEntry): void {
  const rows = document.getElementById("logrows");
  if (!rows) return;
  const row = el("div", { class: `row ${DIR_CLASS[entry.dir] ?? "event"}` });
  row.appendChild(el("span", { class: "ts" }, `+${String(Math.round(entry.ts)).padStart(5, " ")}ms`));
  row.appendChild(el("span", { class: "arrow" }, DIR_ARROW[entry.dir] ?? "•"));
  row.appendChild(el("span", { class: "kind" }, entry.kind));
  row.appendChild(el("span", { class: "method" }, entry.method ?? (entry.id !== undefined ? `⇦ id ${entry.id}` : "")));
  if (entry.payload) row.appendChild(el("span", { class: "payload" }, ` ${entry.payload}`));
  const nearBottom = rows.scrollTop + rows.clientHeight >= rows.scrollHeight - 40;
  rows.appendChild(row);
  rowCount++;
  while (rows.childElementCount > 600) rows.firstElementChild?.remove();
  if (nearBottom) rows.scrollTop = rows.scrollHeight;
  const count = document.getElementById("logcount");
  if (count) count.textContent = `${rowCount} messages`;
}

/** Append locally AND forward to the Node harness. */
function log(entry: LogEntry): void {
  appendRow(entry);
  try {
    window.__mcpLog(entry);
  } catch {
    // binding unavailable (page opened outside harness) — panel still works
  }
}

// Node pushes its own entries (console errors, network failures, notes) here.
window.__appendLog = (entry) => appendRow(entry);

window.__setChecks = (checks) => {
  for (const c of checks) {
    const chip = document.getElementById(`chip-${c.id}`);
    if (!chip) continue;
    const status = c.status ?? (c.pass ? "pass" : "fail");
    for (const s of ["pass", "fail", "info", "skip"]) {
      chip.classList.toggle(s, status === s);
    }
    chip.title = `${status.toUpperCase()} — ${c.detail}`;
  }
};

/* ------------------------------------------------------- logging transport */

function kindOf(message: JSONRPCMessage): string {
  const m = message as { method?: string; id?: unknown };
  if (m.method !== undefined) return m.id !== undefined ? "request" : "notif";
  return "response";
}

function recordCassetteFrame(
  enabled: boolean,
  dir: PostMessageDirection,
  instance: number,
  message: unknown,
): void {
  if (!enabled) return;
  try {
    window.__mcpCassetteFrame?.({ dir, instance, message });
  } catch {
    // binding unavailable outside harness
  }
}

/**
 * Wraps PostMessageTransport (and optional FaultyTransport) so every delivered
 * JSON-RPC message in both directions is logged with direction, timestamp,
 * method, truncated payload, timeline markers, and optional raw cassette capture.
 */
class LoggingTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: unknown) => void;
  sessionId?: string;
  setProtocolVersion?: (version: string) => void;
  private initId: unknown = null;
  private toolResultsSent = 0;
  private readonly wire: Transport;
  private readonly faultManaged: boolean;

  constructor(
    inner: PostMessageTransport,
    /** profile mode: which app instance this transport serves, and the OTHER
     * instance's nonce so cross-instance leakage is detectable on the wire */
    private profileCtx?: { instance: number; otherNonce: string },
    /** true once sandbox-page reports inner-navigated (GHSA-h9j8-vj8g-v3gg) */
    private isEscaped?: () => boolean,
    private readonly cassetteOpts?: { record?: boolean; faults?: FaultConfig },
    private readonly isRemount = false,
    private readonly onInitResponseSent?: (result: unknown, error: unknown) => void,
  ) {
    const instance = profileCtx?.instance ?? 1;
    if (hasActiveFaults(cassetteOpts?.faults)) {
      this.faultManaged = true;
      this.wire = new FaultyTransport(inner, cassetteOpts!.faults, {
        instance,
        onFault: (ev: FaultEvent) => {
          log(
            this.tag({
              ts: now(),
              dir: "event",
              kind: "event",
              method: "fault-injected",
              payload: truncatePayload(
                `${ev.dir ?? ev.channel} ${ev.method ?? "(response)"} -> ${ev.action} (${ev.detail})`,
              ),
            }),
          );
        },
        onDelivered: (dir, message) => {
          if (dir === "host→app") this.observeOutgoing(message);
        },
      });
    } else {
      this.faultManaged = false;
      this.wire = inner;
    }
  }

  private tag(entry: LogEntry): LogEntry {
    if (this.profileCtx) entry.instance = this.profileCtx.instance;
    if (this.isRemount) entry.remount = true;
    return entry;
  }

  private observeIncoming(message: JSONRPCMessage): void {
    const instance = this.profileCtx?.instance ?? 1;
    recordCassetteFrame(Boolean(this.cassetteOpts?.record), "app→host", instance, message);
    const m = message as { method?: string; id?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const entry: LogEntry = {
      ts: now(),
      dir: "app→host",
      kind: kindOf(message),
      method: m.method,
      id: m.id as string | number | undefined,
      payload: truncatePayload(m.params ?? m.result ?? m.error ?? {}),
    };
    if (m.method === "ui/initialize") {
      this.initId = m.id;
      entry.marker = "ui-initialize";
      const appCaps = (
        m.params as { appCapabilities?: { tools?: unknown; availableDisplayModes?: unknown } } | undefined
      )?.appCapabilities;
      const data: Record<string, unknown> = {};
      if (appCaps?.tools && typeof appCaps.tools === "object") {
        data.viewToolsCapability = appCaps.tools;
      }
      if (appCaps && "availableDisplayModes" in appCaps && appCaps.availableDisplayModes !== undefined) {
        data.deprecatedAppDisplayModes = appCaps.availableDisplayModes;
      }
      if (Object.keys(data).length > 0) entry.data = data;
    } else if (m.method === "ui/notifications/initialized") {
      entry.marker = "ui-ready";
    } else if (m.method === "notifications/tools/list_changed") {
      entry.marker = "view-tools-changed";
    }
    log(this.tag(entry));
    if (this.profileCtx && JSON.stringify(message).includes(this.profileCtx.otherNonce)) {
      log(this.tag({
        ts: now(), dir: "error", kind: "event", method: "cross-instance-leak",
        payload: `frame on instance #${this.profileCtx.instance} carries instance #${this.profileCtx.instance === 1 ? 2 : 1}'s marker`,
        marker: "cross-instance-leak",
        data: { receivedOn: this.profileCtx.instance },
      }));
    }
  }

  private observeOutgoing(message: JSONRPCMessage): void {
    const instance = this.profileCtx?.instance ?? 1;
    recordCassetteFrame(Boolean(this.cassetteOpts?.record), "host→app", instance, message);
    const m = message as { method?: string; id?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const entry: LogEntry = {
      ts: now(),
      dir: "host→app",
      kind: kindOf(message),
      method: m.method,
      id: m.id as string | number | undefined,
      payload: truncatePayload(m.params ?? m.result ?? m.error ?? {}),
    };
    if (m.method === "ui/notifications/sandbox-resource-ready") {
      entry.marker = "html-injected";
    } else if (m.method === undefined && this.initId !== null && m.id === this.initId) {
      entry.marker = "ui-initialize-response";
      const err = m.error as { code?: number; message?: string } | undefined;
      if (err) {
        entry.method = "(ui/initialize REJECTED)";
        entry.data = { code: err.code, message: err.message };
      } else {
        entry.method = "(ui/initialize response)";
      }
      this.onInitResponseSent?.(m.result, m.error);
    } else if (!this.isRemount && this.profileCtx && m.method === "ui/notifications/tool-result") {
      this.toolResultsSent++;
      if (this.profileCtx.instance === 1) {
        entry.marker = this.toolResultsSent === 1 ? "tool-result-delivered" : "second-tool-result";
      }
    }
    log(this.tag(entry));
  }

  async start(): Promise<void> {
    this.wire.onclose = () => this.onclose?.();
    this.wire.onerror = (error: Error) => {
      log({ ts: now(), dir: "error", kind: "transport", method: "transport-error", payload: truncatePayload(error.message) });
      this.onerror?.(error);
    };
    this.wire.onmessage = (message: JSONRPCMessage, extra?: unknown) => {
      if (this.isEscaped?.()) {
        const m = message as { method?: string; id?: unknown };
        log(this.tag({
          ts: now(), dir: "error", kind: "event", method: "blocked-escaped-message",
          payload: truncatePayload({ method: m.method, id: m.id }),
        }));
        return;
      }
      this.observeIncoming(message);
      this.onmessage?.(message, extra);
    };
    await this.wire.start();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.isEscaped?.()) {
      const m = message as { method?: string };
      log(this.tag({
        ts: now(), dir: "error", kind: "event", method: "blocked-escaped-send",
        payload: truncatePayload({ method: m.method }),
      }));
      return;
    }
    if (!this.faultManaged) this.observeOutgoing(message);
    await this.wire.send(message);
  }

  async close(): Promise<void> {
    await this.wire.close();
  }
}

/* ------------------------------------------------------------ main harness */

interface InstanceRuntimeContext {
  instance: number;
  getHostContext: () => McpUiHostContext;
  availableDisplayModes: McpUiDisplayMode[];
  defaultDisplayMode: McpUiDisplayMode;
  displayModeByInstance: Map<number, McpUiDisplayMode>;
  viewStateByInstance: Map<number, Record<string, unknown> | null>;
  isRemount?: boolean;
}

function resolveInitialDisplayModes(config: HarnessConfig): {
  availableDisplayModes: McpUiDisplayMode[];
  displayMode: McpUiDisplayMode;
} {
  const resourceUiMeta: McpUiResourceMeta = {
    availableDisplayModes: Array.isArray(config.resource.availableDisplayModes)
      ? (config.resource.availableDisplayModes as McpUiDisplayMode[])
      : undefined,
    preferredDisplayMode:
      typeof config.resource.preferredDisplayMode === "string"
        ? (config.resource.preferredDisplayMode as McpUiDisplayMode)
        : undefined,
  };
  const declared = getViewDisplayModes(resourceUiMeta);
  const availableDisplayModes: McpUiDisplayMode[] =
    declared && declared.length > 0 ? declared : ["inline"];
  const preferred = getPreferredDisplayMode(resourceUiMeta, availableDisplayModes);
  const displayMode: McpUiDisplayMode = preferred ?? availableDisplayModes[0] ?? "inline";
  return { availableDisplayModes, displayMode };
}

/**
 * The hostContext both bridges hand the app in the ui/initialize result.
 *
 * `toolInfo` is the 2026-01-26 apps spec field an app reads to learn the name
 * the host knows a tool by — the one thing that survives a namespacing
 * aggregator (ext-apps#745, #753). `toolInfo.id` is filled in later: this
 * harness mounts the view from resources/read and only then simulates the
 * model's tools/call, so the request id does not exist yet at handshake time.
 */
function hostContext(
  config: HarnessConfig,
  displayModes: { availableDisplayModes: McpUiDisplayMode[]; displayMode: McpUiDisplayMode },
  viewState?: Record<string, unknown> | null,
): McpUiHostContext {
  const ctx: McpUiHostContext = {
    toolInfo: { tool: config.toolDefinition },
    theme: "light",
    platform: "web",
    displayMode: displayModes.displayMode,
    availableDisplayModes: displayModes.availableDisplayModes,
    containerDimensions: { maxHeight: 4000 },
    locale: navigator.language,
  };
  if (config.mode === "trusted") ctx.viewState = viewState ?? null;
  return ctx;
}

/**
 * Publish the real JSON-RPC id of the tools/call once it is on the wire.
 * Never throws: it runs between the server call and the tool-result, and
 * failing here would send the app a tool-cancelled for a call that succeeded.
 */
async function announceToolCallId(
  bridge: AppBridge,
  config: HarnessConfig,
  instance: number,
  getHostContext: () => McpUiHostContext,
  isEscaped: () => boolean,
): Promise<void> {
  try {
    if (isEscaped()) return;
    const id = (await window.__mcpProxy("harness/tool-call-id", { instance })) as
      | string
      | number
      | null;
    if (id === null || isEscaped()) return;
    bridge.setHostContext({
      ...getHostContext(),
      toolInfo: { id, tool: config.toolDefinition },
    });
  } catch (e) {
    log({
      ts: now(), dir: "error", kind: "event", method: "tool-call-id-unavailable",
      payload: truncatePayload(e instanceof Error ? e.message : e),
    });
  }
}

async function main(): Promise<void> {
  const config: HarnessConfig = await (await fetch("/config")).json();
  buildPanel(config);
  for (const entry of config.backlog ?? []) appendRow(entry);

  const sandboxOrigin = new URL(config.sandboxUrl).origin;
  const escapedWindows = new WeakSet<Window>();
  const windowInstances = new WeakMap<Window, number>();
  const windowTokens = new WeakMap<Window, string>();

  const mintSandboxToken = (): string =>
    crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  const trackSandboxIframe = (iframe: HTMLIFrameElement, instance: number, token: string): Window => {
    const win = iframe.contentWindow!;
    windowInstances.set(win, instance);
    windowTokens.set(win, token);
    return win;
  };

  // Filter __mcpAppDebug messages (CSP violations, navigation escapes, etc.
  // from the sandbox) BEFORE the transport's listener sees them. Registered
  // first + capture so stopImmediatePropagation keeps them out of PostMessageTransport.
  window.addEventListener(
    "message",
    (event: MessageEvent) => {
      const d = event.data;
      if (!d || typeof d !== "object" || !("__mcpAppDebug" in d)) return;
      event.stopImmediatePropagation();
      if (event.origin !== sandboxOrigin) return;
      const srcWin = event.source as Window | null;
      const inst = srcWin ? windowInstances.get(srcWin) : undefined;
      if (inst === undefined) return;
      const expectedToken = windowTokens.get(srcWin!);
      const { __mcpAppDebug: name, sandboxToken, ...data } = d as Record<string, unknown>;
      if (name === "inner-navigated") {
        if (!expectedToken || sandboxToken !== expectedToken) return;
        escapedWindows.add(srcWin!);
        log({
          ts: now(), dir: "error", kind: "event", method: "inner-navigated",
          payload: truncatePayload(data), marker: "inner-navigated", data,
          ...(inst !== 1 ? { instance: inst } : {}),
        });
        return;
      }
      if (expectedToken && sandboxToken !== undefined && sandboxToken !== expectedToken) return;
      if (name === "csp-violation") {
        log({
          ts: now(), dir: "error", kind: "event", method: "csp-violation",
          payload: truncatePayload(data), marker: "csp-violation", data,
          ...(inst !== 1 ? { instance: inst } : {}),
        });
      } else {
        log({
          ts: now(), dir: "event", kind: "event", method: String(name),
          payload: truncatePayload(data), ...(inst !== 1 ? { instance: inst } : {}),
        });
      }
    },
    true,
  );

  if (!config.resource.html) {
    const holder = document.getElementById("frameholder")!;
    holder.appendChild(
      el("div", { id: "appmsg" },
        `UI resource could not be loaded — nothing to render.\n${config.resource.error ?? ""}` +
        `\n\nThis is exactly what a client shows: nothing. See the checks above for why.`),
    );
    log({ ts: now(), dir: "error", kind: "event", method: "resource-missing", payload: config.resource.error });
    return;
  }

  // --- AppBridge capabilities & per-instance runtime state
  const sandboxAttr = config.profile?.sandbox ?? "allow-scripts allow-same-origin allow-forms";
  const initialModes = resolveInitialDisplayModes(config);
  const displayModeByInstance = new Map<number, McpUiDisplayMode>([
    [1, initialModes.displayMode],
    [2, initialModes.displayMode],
  ]);
  const viewStateByInstance = new Map<number, Record<string, unknown> | null>([
    [1, config.initialViewState !== undefined ? JSON.parse(JSON.stringify(config.initialViewState)) : null],
    [2, null],
  ]);
  const buildHostContext = (instance: number): McpUiHostContext =>
    hostContext(
      config,
      {
        availableDisplayModes: initialModes.availableDisplayModes,
        displayMode: displayModeByInstance.get(instance) ?? initialModes.displayMode,
      },
      viewStateByInstance.get(instance) ?? null,
    );

  // strict mode: no optional handlers registered, capabilities {} — app
  // requests beyond ping/ui/initialize get JSON-RPC errors, as with a
  // maximally restrictive host.
  const capabilities =
    config.mode === "strict"
      ? {}
      : {
          openLinks: {},
          serverTools: (config.serverCapabilities?.tools as Record<string, boolean>) ?? {},
          serverResources: (config.serverCapabilities?.resources as Record<string, boolean>) ?? {},
          updateModelContext: { text: {} },
          message: { text: {} },
          logging: {},
          viewState: { maxBytes: DEFAULT_VIEW_STATE_MAX_BYTES },
        };

  const profile = config.profile;
  const holder = document.getElementById("frameholder")!;

  const mountBridge = async (opts: {
    instance: number;
    html: string;
    proxyOp: string;
    nonce?: string;
    otherNonce?: string;
    isRemount?: boolean;
    insertFirst?: boolean;
    onInitResponseSent?: (result: unknown, error: unknown) => void;
    initTimeoutMs?: number;
  }): Promise<{ bridge: AppBridge; iframe: HTMLIFrameElement; isEscaped: () => boolean; ready: boolean }> => {
    const { instance, isRemount = false } = opts;
    const iframe = createSandboxIframe(config, sandboxAttr);
    const proxyReady = waitForProxyReady(iframe, instance, Boolean(config.cassette?.record), isRemount);
    if (opts.insertFirst && holder.firstChild) holder.insertBefore(iframe, holder.firstChild);
    else holder.appendChild(iframe);
    const token = mintSandboxToken();
    const win = trackSandboxIframe(iframe, instance, token);
    const isEscaped = () => escapedWindows.has(win);
    iframe.src = config.sandboxUrl;
    if (instance === 1) {
      log({
        ts: now(), dir: "event", kind: "event",
        method: isRemount ? "sandbox-remounting" : "sandbox-loading",
        payload: config.sandboxUrl,
        ...(isRemount ? { remount: true } : {}),
      });
    }
    await proxyReady;

    const getHostContext = () => buildHostContext(instance);
    const bridge = new AppBridge(
      null,
      { name: "mcp-app-debug", version: __APP_VERSION__ },
      capabilities,
      { hostContext: getHostContext() },
    );
    if (config.mode === "trusted") {
      registerProxyHandlers(bridge, {
        instance,
        getHostContext,
        availableDisplayModes: initialModes.availableDisplayModes,
        defaultDisplayMode: initialModes.displayMode,
        displayModeByInstance,
        viewStateByInstance,
        isRemount,
      });
    }
    wireCommonBridgeHandlers(bridge, iframe, instance, isRemount);

    const initialized = new Promise<boolean>((resolve) => {
      bridge.oninitialized = () => resolve(true);
    });
    const transport = new LoggingTransport(
      new PostMessageTransport(win, win),
      opts.otherNonce ? { instance, otherNonce: opts.otherNonce } : undefined,
      isEscaped,
      config.cassette,
      isRemount,
      opts.onInitResponseSent,
    );
    await bridge.connect(transport);

    // Inject app HTML into the sandbox (CSP applied via HTTP header there).
    await bridge.sendSandboxResourceReady({
      html: opts.html,
      csp: config.resource.csp as never,
      permissions: config.resource.permissions as never,
      sandboxToken: token,
      ...(profile ? { sandbox: profile.sandbox } : {}),
    } as never);

    const ready = opts.initTimeoutMs
      ? await Promise.race([
          initialized,
          sleep(opts.initTimeoutMs).then(() => false),
        ])
      : await initialized;
    if (ready) {
      if (instance === 1 && !isRemount) {
        const appCaps = bridge.getAppCapabilities();
        if (appCaps?.tools) {
          log({
            ts: now(), dir: "event", kind: "event", method: "view-tools/capability",
            payload: truncatePayload(appCaps.tools),
          });
        }
      }
      await deliverInitialToolCall(bridge, config, instance, opts.proxyOp, getHostContext, opts.nonce, isEscaped);
    }
    return { bridge, iframe, isEscaped, ready };
  };

  let current1: { bridge: AppBridge; iframe: HTMLIFrameElement; isEscaped: () => boolean } | null = null;
  let initialDone!: () => void;
  const initialReadyAndDelivered = new Promise<void>((r) => { initialDone = r; });

  const remountBtn = document.getElementById("btn-remount") as HTMLButtonElement | null;
  let remountInFlight = false;
  const remountInstance1 = async (): Promise<void> => {
    if (remountInFlight || !config.resource.html) return;
    remountInFlight = true;
    if (remountBtn) remountBtn.disabled = true;
    try {
      await initialReadyAndDelivered;
      const expectedViewState = viewStateByInstance.get(1) ?? null;
      const expectedJson = JSON.stringify(expectedViewState);
      const expectedBytes = expectedViewState === null ? 0 : utf8Bytes(expectedJson);

      if (current1) {
        await current1.bridge.close().catch(() => {});
        current1.iframe.remove();
        current1 = null;
      }
      displayModeByInstance.set(1, initialModes.displayMode);

      let sawInitResult = false;
      let observedViewState: unknown;
      let initError: string | undefined;
      const mounted = await mountBridge({
        instance: 1,
        html: config.resource.html,
        proxyOp: "tools/call:harness",
        nonce: profile?.instanceNonces[0],
        otherNonce: profile?.instanceNonces[1],
        isRemount: true,
        insertFirst: true,
        initTimeoutMs: 5000,
        onInitResponseSent: (result, error) => {
          if (error) {
            const e = error as { code?: number; message?: string };
            initError = `ui/initialize rejected (${e.code ?? "error"}: ${e.message ?? "no message"})`;
            return;
          }
          sawInitResult = true;
          observedViewState = (result as { hostContext?: { viewState?: unknown } } | undefined)?.hostContext?.viewState;
        },
      });
      current1 = mounted;

      if (initError || !mounted.ready) {
        const msg = initError ?? "remount timed out waiting for ui/ready";
        log({
          ts: now(), dir: "error", kind: "event", method: "ui-view-state-remount",
          marker: "ui-view-state-remount", remount: true,
          payload: msg,
          data: { completed: true, error: msg },
        });
        return;
      }
      const restoredMatches =
        config.mode === "trusted"
          ? sawInitResult && JSON.stringify(observedViewState ?? null) === expectedJson
          : undefined;
      log({
        ts: now(),
        dir: "event",
        kind: "event",
        method: "ui-view-state-remount",
        marker: "ui-view-state-remount",
        remount: true,
        payload:
          config.mode === "trusted"
            ? restoredMatches
              ? expectedViewState !== null
                ? `remount restored viewState (${expectedBytes} bytes)`
                : "remount restored cleared viewState (null)"
              : "remount viewState mismatch"
            : "remount completed (strict mode: no viewState)",
        data: {
          completed: true,
          ...(restoredMatches !== undefined ? { restoredMatches, restoredBytes: expectedBytes, hasState: expectedViewState !== null } : {}),
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log({
        ts: now(), dir: "error", kind: "event", method: "ui-view-state-remount",
        marker: "ui-view-state-remount", remount: true,
        payload: `remount failed: ${msg}`,
        data: { completed: true, error: msg },
      });
    } finally {
      remountInFlight = false;
      if (remountBtn) remountBtn.disabled = false;
    }
  };
  window.__mcpRemount = remountInstance1;
  remountBtn?.addEventListener("click", () => { void remountInstance1(); });

  try {
    current1 = await mountBridge({
      instance: 1,
      html: config.resource.html,
      proxyOp: "tools/call:harness",
      nonce: profile?.instanceNonces[0],
      otherNonce: profile?.instanceNonces[1],
    });
  } finally {
    initialDone();
  }

  if (profile && current1) {
    runProfileExtras(config, current1.bridge, current1.isEscaped, () =>
      mountSecondInstance(config, mountBridge),
    ).catch((e) => {
      log({ ts: now(), dir: "error", kind: "event", method: "profile-extras-error", payload: truncatePayload(e instanceof Error ? e.stack ?? e.message : e) });
    });
  }
}

/* ------------------------------------------------ profile mode (checks 8-10) */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Host-added _meta marker so cross-instance leakage is observable on the wire. */
function plantNonce<T>(result: T, nonce: string): T {
  const r = result as { _meta?: Record<string, unknown> };
  r._meta = { ...(r._meta ?? {}), "com.mcp-app-debug/instance": nonce };
  return result;
}

function createSandboxIframe(config: HarnessConfig, sandboxAttr: string): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", sandboxAttr);
  const allowAttr = buildAllowAttribute(config.resource.permissions as never);
  if (allowAttr) iframe.setAttribute("allow", allowAttr);
  return iframe;
}

function waitForProxyReady(
  iframe: HTMLIFrameElement,
  instance: number,
  recordFrames = false,
  isRemount = false,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const listener = ({ source, data }: MessageEvent) => {
      if (source === iframe.contentWindow && data?.method === "ui/notifications/sandbox-proxy-ready") {
        window.removeEventListener("message", listener);
        recordCassetteFrame(recordFrames, "app→host", instance, data);
        log({
          ts: now(), dir: "app→host", kind: "notif",
          method: "ui/notifications/sandbox-proxy-ready", payload: "{}",
          ...(instance !== 1 ? { instance } : {}),
          ...(isRemount ? { remount: true } : {}),
        });
        resolve();
      }
    };
    window.addEventListener("message", listener);
  });
}

function wireCommonBridgeHandlers(
  bridge: AppBridge,
  iframe: HTMLIFrameElement,
  instance: number,
  isRemount = false,
): void {
  bridge.onsizechange = ({ height }) => {
    if (height !== undefined) iframe.style.height = `${Math.min(height, 4000)}px`;
  };
  bridge.onloggingmessage = (params) => {
    log({
      ts: now(), dir: "event", kind: "event", method: `app-log/${params.level}`,
      payload: truncatePayload(params.data),
      ...(instance !== 1 ? { instance } : {}),
      ...(isRemount ? { remount: true } : {}),
    });
  };
  bridge.setNotificationHandler("notifications/tools/list_changed", async () => {
    log({
      ts: now(), dir: "event", kind: "event", method: "view-tools/list_changed",
      payload: "view reported updated client/WebMCP tool list",
      ...(instance !== 1 ? { instance } : {}),
      ...(isRemount ? { remount: true } : {}),
    });
  });
}

/** Simulate the LLM host flow: send input, call server tool, deliver result (unless escaped). */
async function deliverInitialToolCall(
  bridge: AppBridge,
  config: HarnessConfig,
  instance: number,
  proxyOp: string,
  getHostContext: () => McpUiHostContext,
  nonce: string | undefined,
  isEscaped: () => boolean,
): Promise<void> {
  if (isEscaped()) return;
  await bridge.sendToolInput({ arguments: config.toolArgs });
  try {
    const result = await window.__mcpProxy(proxyOp, {
      name: config.toolName,
      arguments: config.toolArgs,
    });
    await announceToolCallId(bridge, config, instance, getHostContext, isEscaped);
    if (!isEscaped()) {
      await bridge.sendToolResult(nonce ? plantNonce(result, nonce) : result);
    }
  } catch (e) {
    if (!isEscaped()) {
      await bridge.sendToolCancelled({ reason: e instanceof Error ? e.message : String(e) });
    }
  }
}

/** Manual proxy handlers — the Node side holds the real MCP client. */
function registerProxyHandlers(bridge: AppBridge, ctx: InstanceRuntimeContext): void {
  const tagMeta = () => ({
    ...(ctx.instance !== 1 ? { instance: ctx.instance } : {}),
    ...(ctx.isRemount ? { remount: true } : {}),
  });
  bridge.oncalltool = async (params) => {
    const result = await window.__mcpProxy("tools/call", params);
    const rejection = (result as { __mcpAppDebugRpcError?: { code: number; message: string } })
      ?.__mcpAppDebugRpcError;
    // A namespacing aggregator answers an unowned name with a JSON-RPC error,
    // not a result — Protocol turns a thrown `code` into exactly that frame.
    if (rejection) throw Object.assign(new Error(rejection.message), { code: rejection.code });
    return result;
  };
  // ext-apps 2.x replaces (Schema, handler) with the method-name form on Protocol.
  bridge.setRequestHandler("tools/list", async () => await window.__mcpProxy("tools/list", {}));
  bridge.onlistresources = async (params) =>
    await window.__mcpProxy("resources/list", params ?? {});
  bridge.onreadresource = async (params) =>
    await window.__mcpProxy("resources/read", params);
  bridge.onlistresourcetemplates = async (params) =>
    await window.__mcpProxy("resources/templates/list", params ?? {});
  bridge.onlistprompts = async (params) =>
    await window.__mcpProxy("prompts/list", params ?? {});
  bridge.onmessage = async (params) => {
    log({ ts: now(), dir: "event", kind: "event", method: "ui/message accepted", payload: truncatePayload(params), ...tagMeta() });
    return {};
  };
  bridge.onopenlink = async (params) => {
    log({ ts: now(), dir: "event", kind: "event", method: "ui/open-link (not opened by debug host)", payload: truncatePayload(params), ...tagMeta() });
    return {};
  };
  bridge.onupdatemodelcontext = async (params) => {
    log({ ts: now(), dir: "event", kind: "event", method: "model-context updated", payload: truncatePayload(params), ...tagMeta() });
    return {};
  };
  bridge.onrequestdisplaymode = async (params) => {
    const current = ctx.displayModeByInstance.get(ctx.instance) ?? ctx.defaultDisplayMode;
    if (ctx.availableDisplayModes.includes(params.mode)) {
      ctx.displayModeByInstance.set(ctx.instance, params.mode);
      bridge.setHostContext(ctx.getHostContext());
      log({
        ts: now(), dir: "event", kind: "event", method: "ui/request-display-mode",
        payload: `displayMode ${current} -> ${params.mode}`, ...tagMeta(),
      });
      return { mode: params.mode };
    }
    log({
      ts: now(), dir: "event", kind: "event", method: "ui/request-display-mode",
      payload: `rejected "${params.mode}" (allowed: ${ctx.availableDisplayModes.join(", ")}); staying in "${current}"`,
      ...tagMeta(),
    });
    return { mode: current };
  };
  bridge.onsetviewstate = async ({ state }) => {
    const next = state === null ? null : state;
    ctx.viewStateByInstance.set(ctx.instance, next);
    const bytes = next === null ? 0 : utf8Bytes(JSON.stringify(next));
    const status = next === null ? "cleared" : "saved";
    log({
      ts: now(),
      dir: "event",
      kind: "event",
      method: "ui-set-view-state",
      marker: "ui-set-view-state",
      payload: next === null ? "viewState cleared (0 bytes)" : `viewState saved (${bytes} bytes)`,
      data: { status, bytes, hasState: next !== null },
      ...tagMeta(),
    });
    return {};
  };
}

/** Checks 8 and 9: a second tools/call with varied arguments, and a second
 * concurrent instance of the same view. Check 10 runs from Node (Playwright
 * sees popups; this page cannot). */
async function runProfileExtras(
  config: HarnessConfig,
  bridge: AppBridge,
  isEscaped1: () => boolean,
  launchSecondInstance: () => Promise<void>,
): Promise<void> {
  const profile = config.profile!;

  if (profile.mountSecondInstance) {
    launchSecondInstance().catch((e) => {
      log({
        ts: now(), dir: "error", kind: "event", method: "instance2-error",
        payload: truncatePayload(e instanceof Error ? e.message : e),
        marker: "instance2-skipped", instance: 2,
      });
    });
  } else {
    log({
      ts: now(), dir: "event", kind: "event", method: "instance2-skipped",
      payload: `profile ${profile.name} mounts at most 1 concurrent instance`,
      marker: "instance2-skipped", instance: 2,
    });
  }

  if (!profile.secondToolArgs || isEscaped1()) return;
  // Give the app a beat to render state #1 before changing it.
  await sleep(800);
  if (isEscaped1()) return;
  log({
    ts: now(), dir: "server", kind: "event", method: "tools/call (redelivery probe)",
    payload: truncatePayload(profile.secondToolArgs), marker: "second-call-sent",
  });
  try {
    const result2 = await window.__mcpProxy("tools/call:redelivery", {
      name: config.toolName,
      arguments: profile.secondToolArgs,
    });
    if (profile.redeliversToolResult) {
      if (!isEscaped1()) {
        // Real hosts deliver error results too — check 8 judges isError itself.
        await bridge.sendToolResult(plantNonce(result2, profile.instanceNonces[0]));
      }
    } else {
      log({
        ts: now(), dir: "event", kind: "event", method: "second-tool-result-withheld",
        payload: `profile ${profile.name}: redeliversToolResult=false — tool-result #2 not delivered (ext-apps#750 symptom 1)`,
        marker: "second-tool-result-withheld",
      });
    }
  } catch {
    // the Node proxy already recorded the failure in state.secondCall
  }
}

async function mountSecondInstance(
  config: HarnessConfig,
  mountBridge: (opts: {
    instance: number;
    html: string;
    proxyOp: string;
    nonce?: string;
    otherNonce?: string;
  }) => Promise<unknown>,
): Promise<void> {
  const profile = config.profile!;

  // Fresh resources/read — a singleton ui:// resource surfaces here.
  let html2: string | null = null;
  let readError: string | undefined;
  try {
    const r = (await window.__mcpProxy("resources/read", { uri: config.resource.uri })) as {
      contents?: Array<{ text?: unknown; blob?: unknown }>;
    };
    const c = r?.contents?.[0];
    html2 =
      typeof c?.text === "string" ? c.text
      : typeof c?.blob === "string" ? atob(c.blob)
      : null;
    if (html2 === null) readError = "second resources/read returned no text/blob content (singleton ui:// resource)";
  } catch (e) {
    readError = `second resources/read failed (singleton ui:// resource): ${e instanceof Error ? e.message : e}`;
  }
  if (html2 === null) {
    log({
      ts: now(), dir: "event", kind: "event", method: "instance2-skipped",
      payload: readError, marker: "instance2-skipped", instance: 2,
    });
    return;
  }

  await mountBridge({
    instance: 2,
    html: html2,
    proxyOp: "tools/call:instance2",
    nonce: profile.instanceNonces[1],
    otherNonce: profile.instanceNonces[0],
  });
}

main().catch((e) => {
  log({ ts: now(), dir: "error", kind: "event", method: "harness-error", payload: truncatePayload(e instanceof Error ? e.stack ?? e.message : e) });
});
