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
  canonicalJson,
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
  :root {
    color-scheme: light dark;

    /* Surfaces & Ink - Pure Paper Light (v3) */
    --bg: #f8f8f9;
    --surface: #ffffff;
    --surface-2: #ffffff;
    --surface-subtle: #f1f1f3;
    --surface-hover: #e8e8ec;
    --border: rgba(15, 15, 20, 0.08);
    --border-strong: rgba(15, 15, 20, 0.16);
    --ink: #111113;
    --ink-2: #52525b;
    --ink-3: #71717a;

    /* Brand Accent - Signal Terracotta */
    --accent: #d94e2a;
    --accent-hover: #c2411f;
    --accent-soft: rgba(217, 78, 42, 0.10);
    --accent-ink: #9f3216;
    --on-accent: #ffffff;

    /* Translucent Semantic Tokens (Light) */
    --forest: #15803d;
    --forest-soft: rgba(21, 128, 61, 0.10);
    --forest-ink: #14532d;

    --ochre: #b45309;
    --ochre-soft: rgba(180, 83, 9, 0.11);
    --ochre-ink: #78350f;

    --crimson: #dc2626;
    --crimson-soft: rgba(220, 38, 38, 0.10);
    --crimson-ink: #991b1b;

    --steel: #0369a1;
    --steel-soft: rgba(3, 105, 161, 0.10);
    --steel-ink: #0c4a6e;

    --pause: #52525b;
    --pause-soft: #f1f1f3;
    --pause-ink: #27272a;

    /* Elevation & Geometry */
    --dot-grid: rgba(15, 15, 20, 0.06);
    --shadow-sm: 0 1px 2px rgba(15, 15, 20, 0.05);
    --shadow-md: 0 10px 28px rgba(15, 15, 20, 0.10);
    --radius-sm: 6px;
    --radius: 10px;
    --topbar-h: 46px;
    --font-ui: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;

    accent-color: var(--accent);
  }

  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #0c0c0d;
      --surface: #131315;
      --surface-2: #1a1a1d;
      --surface-subtle: #1f1f23;
      --surface-hover: #27272c;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.15);
      --ink: #f4f4f6;
      --ink-2: #a1a1aa;
      --ink-3: #7c7c86;

      --accent: #f06a43;
      --accent-hover: #f5805d;
      --accent-soft: rgba(240, 106, 67, 0.14);
      --accent-ink: #ffb39b;
      --on-accent: #0c0c0d;

      --forest: #34d399;
      --forest-soft: rgba(52, 211, 153, 0.13);
      --forest-ink: #a7f3d0;

      --ochre: #fbbf24;
      --ochre-soft: rgba(251, 191, 36, 0.14);
      --ochre-ink: #fde68a;

      --crimson: #f87171;
      --crimson-soft: rgba(248, 113, 113, 0.14);
      --crimson-ink: #fecaca;

      --steel: #60a5fa;
      --steel-soft: rgba(96, 165, 250, 0.14);
      --steel-ink: #bfdbfe;

      --pause: #a1a1aa;
      --pause-soft: #1f1f23;
      --pause-ink: #d4d4d8;

      --dot-grid: rgba(255, 255, 255, 0.06);
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35), 0 1px 0 rgba(255, 255, 255, 0.04) inset;
      --shadow-md: 0 12px 32px rgba(0, 0, 0, 0.50);
    }
  }

  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #0c0c0d;
    --surface: #131315;
    --surface-2: #1a1a1d;
    --surface-subtle: #1f1f23;
    --surface-hover: #27272c;
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.15);
    --ink: #f4f4f6;
    --ink-2: #a1a1aa;
    --ink-3: #7c7c86;

    --accent: #f06a43;
    --accent-hover: #f5805d;
    --accent-soft: rgba(240, 106, 67, 0.14);
    --accent-ink: #ffb39b;
    --on-accent: #0c0c0d;

    --forest: #34d399;
    --forest-soft: rgba(52, 211, 153, 0.13);
    --forest-ink: #a7f3d0;

    --ochre: #fbbf24;
    --ochre-soft: rgba(251, 191, 36, 0.14);
    --ochre-ink: #fde68a;

    --crimson: #f87171;
    --crimson-soft: rgba(248, 113, 113, 0.14);
    --crimson-ink: #fecaca;

    --steel: #60a5fa;
    --steel-soft: rgba(96, 165, 250, 0.14);
    --steel-ink: #bfdbfe;

    --pause: #a1a1aa;
    --pause-soft: #1f1f23;
    --pause-ink: #d4d4d8;

    --dot-grid: rgba(255, 255, 255, 0.06);
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35), 0 1px 0 rgba(255, 255, 255, 0.04) inset;
    --shadow-md: 0 12px 32px rgba(0, 0, 0, 0.50);
  }

  html[data-theme="light"] {
    color-scheme: light;
  }

  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; }
  body {
    background: var(--bg);
    color: var(--ink);
    font: 13.5px/1.45 var(--font-ui);
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  button, input { font: inherit; color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .hidden { display: none !important; }

  /* 46px Top Instrument Bar */
  .topbar {
    height: var(--topbar-h);
    flex-shrink: 0;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 14px;
    padding: 0 14px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    z-index: 30;
  }
  .topbar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand-mark {
    display: block;
    width: 16px;
    height: 16px;
    color: var(--ink);
    flex-shrink: 0;
  }
  .brand-name {
    font-size: 14.5px;
    font-weight: 650;
    letter-spacing: -0.025em;
    color: var(--ink);
    line-height: 1;
    white-space: nowrap;
  }
  .brand-sep {
    color: var(--border-strong);
    font-family: var(--font-mono);
    font-size: 11px;
  }
  .brand-sub {
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--ink-3);
    white-space: nowrap;
  }
  .brand-ver {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
    color: var(--ink-3);
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-subtle);
    white-space: nowrap;
  }
  .topbar-ctx {
    justify-self: center;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    min-width: 0;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-subtle);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 11.5px;
    color: var(--ink-2);
    overflow: hidden;
  }
  .ctx-seg {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ctx-seg + .ctx-seg {
    padding-left: 8px;
    border-left: 1px solid var(--border);
    flex-shrink: 0;
  }
  .ctx-k {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--ink-3);
  }
  .ctx-v {
    font-weight: 600;
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .topbar-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 8px;
    border-radius: var(--radius-sm);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    border: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--ink-2);
  }
  .badge.trusted {
    background: var(--steel-soft);
    color: var(--steel-ink);
    border-color: transparent;
  }
  .badge.strict {
    background: var(--crimson-soft);
    color: var(--crimson-ink);
    border-color: transparent;
  }
  .badge.profile {
    background: var(--accent-soft);
    color: var(--accent-ink);
    border-color: transparent;
  }

  .bar-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 28px;
    padding: 0 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  .bar-btn:hover:not(:disabled) {
    background: var(--surface-subtle);
    border-color: var(--ink-3);
  }
  .bar-btn:disabled {
    background: var(--surface-subtle);
    color: var(--ink-3);
    border-color: var(--border);
    opacity: 1;
    cursor: not-allowed;
  }

  .icon-btn {
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    flex-shrink: 0;
    transition: color 0.12s ease, border-color 0.12s ease, background 0.12s ease;
  }
  .icon-btn:hover {
    color: var(--ink);
    border-color: var(--border-strong);
    background: var(--surface-subtle);
  }
  #icon-sun { display: none; }
  #icon-moon { display: block; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) #icon-sun { display: block; }
    :root:not([data-theme="light"]) #icon-moon { display: none; }
  }
  html[data-theme="dark"] #icon-sun { display: block; }
  html[data-theme="dark"] #icon-moon { display: none; }

  /* Hairline Check Ledger Strip */
  #checks {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 8px 14px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .checks-summary {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding-right: 12px;
    margin-right: 4px;
    border-right: 1px solid var(--border);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    font-weight: 600;
    color: var(--ink-2);
    white-space: nowrap;
  }
  .checks-summary .sum-pass { color: var(--forest-ink); }
  .checks-summary .sum-fail { color: var(--crimson-ink); }
  .checks-summary .sum-info { color: var(--steel-ink); }
  .checks-summary .sum-skip { color: var(--pause-ink); }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: var(--radius-sm);
    font-size: 11.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: var(--surface-subtle);
    color: var(--ink-2);
    border: 1px solid var(--border);
    cursor: default;
    white-space: nowrap;
  }
  .chip .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ochre);
    flex-shrink: 0;
  }
  .chip.pass {
    background: var(--forest-soft);
    color: var(--forest-ink);
    border-color: transparent;
  }
  .chip.pass .dot { background: var(--forest); }
  .chip.fail {
    background: var(--crimson-soft);
    color: var(--crimson-ink);
    border-color: transparent;
  }
  .chip.fail .dot { background: var(--crimson); }
  .chip.info {
    background: var(--steel-soft);
    color: var(--steel-ink);
    border-color: transparent;
  }
  .chip.info .dot { background: var(--steel); }
  .chip.skip {
    background: var(--pause-soft);
    color: var(--pause-ink);
    border-color: var(--border);
  }
  .chip.skip .dot { background: var(--pause); }

  /* Split-Pane Workbench Body (Shell B) */
  main {
    flex: 1;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 460px;
    min-height: 0;
    overflow: hidden;
  }
  #appcard {
    padding: 14px 16px 16px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background-color: var(--bg);
    background-image: radial-gradient(circle, var(--dot-grid) 1px, transparent 1px);
    background-size: 24px 24px;
  }
  .stage-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .sec-title {
    margin: 0;
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--ink-3);
    white-space: nowrap;
  }
  .stage-meta {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
    color: var(--ink-3);
    white-space: nowrap;
  }
  #frameholder {
    /* Matches hostContext.theme = "light" so transparent MCP Apps stay legible in dark mode */
    background: #ffffff;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow-sm);
    overflow: hidden;
    flex: 1;
    min-height: 320px;
    display: flex;
  }
  #frameholder iframe { border: none; width: 100%; flex: 1; background: #ffffff; }
  #frameholder.has-error { background: var(--surface); }
  #appmsg {
    width: 100%;
    padding: 16px;
    margin: 16px;
    align-self: flex-start;
    border: 1px solid var(--border);
    border-left: 3px solid var(--crimson);
    border-radius: var(--radius-sm);
    background: var(--crimson-soft);
    color: var(--crimson-ink);
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
  }

  /* Docked Protocol Log Panel */
  #logpanel {
    border-left: 1px solid var(--border-strong);
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--surface);
  }
  #logheader {
    padding: 9px 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-shrink: 0;
  }
  #logcount {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    font-weight: 600;
    color: var(--ink-3);
    white-space: nowrap;
  }
  .log-toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 14px;
    border-bottom: 1px solid var(--border);
    background: var(--surface-subtle);
    flex-shrink: 0;
  }
  .log-filter {
    flex: 1;
    min-width: 0;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink);
    font-family: var(--font-mono);
    font-size: 11.5px;
  }
  .log-filter::placeholder { color: var(--ink-3); }
  .seg-bar {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    padding: 2px;
    gap: 1px;
    flex-shrink: 0;
  }
  .seg-opt {
    border: 1px solid transparent;
    background: transparent;
    color: var(--ink-2);
    padding: 2px 7px;
    border-radius: 4px;
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .seg-opt:hover { color: var(--ink); }
  .seg-opt.active {
    background: var(--surface);
    color: var(--ink);
    border-color: var(--border-strong);
  }
  #logrows {
    flex: 1;
    overflow-y: auto;
    padding: 4px 0;
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: 11.5px;
    line-height: 1.5;
  }
  .row {
    padding: 4px 14px;
    border-left: 3px solid var(--border-strong);
    border-bottom: 1px solid var(--border);
    word-break: break-word;
    overflow-wrap: anywhere;
  }
  .row.is-filtered { display: none; }
  .row:hover { background: var(--surface-subtle); }
  .row .ts {
    color: var(--ink-3);
    margin-right: 6px;
    white-space: pre;
  }
  .row .arrow { font-weight: 700; margin-right: 6px; }
  .row .kind {
    color: var(--ink-3);
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-right: 6px;
  }
  .row .method { font-weight: 600; color: var(--ink); }
  .row .payload { color: var(--ink-2); }
  .row.host-app { border-left-color: var(--steel); }
  .row.host-app .arrow, .row.host-app .method { color: var(--steel-ink); }
  .row.app-host { border-left-color: var(--forest); }
  .row.app-host .arrow, .row.app-host .method { color: var(--forest-ink); }
  .row.server { border-left-color: var(--accent); }
  .row.server .arrow, .row.server .method { color: var(--accent-ink); }
  .row.event { border-left-color: var(--ochre); }
  .row.event .arrow, .row.event .method { color: var(--ochre-ink); }
  .row.error {
    border-left-color: var(--crimson);
    background: var(--crimson-soft);
  }
  .row.error .arrow, .row.error .method, .row.error .payload { color: var(--crimson-ink); }

  /* Shortcuts Popover */
  .shortcuts-popover {
    position: fixed;
    right: 14px;
    top: 52px;
    width: 268px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow-md);
    padding: 12px 14px;
    z-index: 60;
  }
  .shortcuts-popover h2 {
    margin: 0 0 8px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--border);
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--ink-2);
  }
  .shortcut-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 4px 0;
    font-size: 12px;
    color: var(--ink-2);
  }
  kbd {
    font-family: var(--font-mono);
    font-size: 11px;
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid var(--border-strong);
    background: var(--surface-subtle);
    color: var(--ink);
  }

  @media (max-width: 960px) {
    html, body { height: auto; overflow: auto; }
    .topbar { height: auto; grid-template-columns: 1fr auto; padding: 8px 12px; gap: 8px; }
    .topbar-ctx { grid-column: 1 / -1; order: 3; justify-self: stretch; }
    main { grid-template-columns: 1fr; overflow: visible; }
    #logpanel { border-left: 0; border-top: 1px solid var(--border-strong); min-height: 360px; }
  }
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

/** Chip 12 exists only when a profile is active; it probes that profile's CSP. */
const CSP_PROBE_CHECK_TITLE: [string, string] = ["resource-csp-effective", "CSP origins"];

const SVG_NS = "http://www.w3.org/2000/svg";
const THEME_STORAGE_KEY = "booyaka:theme";

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function createBrandMark(): SVGElement {
  const svg = svgEl("svg", {
    class: "brand-mark",
    width: "16",
    height: "16",
    viewBox: "0 0 16 16",
    fill: "none",
    "aria-hidden": "true",
  });
  svg.appendChild(svgEl("rect", { x: "0.75", y: "0.75", width: "14.5", height: "14.5", rx: "2", stroke: "currentColor", "stroke-width": "1.25" }));
  svg.appendChild(svgEl("rect", { x: "3", y: "3", width: "5.5", height: "5.5", rx: "0.75", fill: "var(--accent)" }));
  svg.appendChild(svgEl("line", { x1: "10.25", y1: "3.5", x2: "13", y2: "3.5", stroke: "currentColor", "stroke-width": "1.25", "stroke-linecap": "square" }));
  svg.appendChild(svgEl("line", { x1: "10.25", y1: "6.5", x2: "13", y2: "6.5", stroke: "currentColor", "stroke-width": "1.25", "stroke-linecap": "square" }));
  svg.appendChild(svgEl("line", { x1: "3", y1: "11.5", x2: "13", y2: "11.5", stroke: "currentColor", "stroke-width": "1.25", "stroke-linecap": "square" }));
  return svg;
}

function createThemeIcons(): [SVGElement, SVGElement] {
  const sun = svgEl("svg", { id: "icon-sun", width: "15", height: "15", viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" });
  sun.appendChild(svgEl("circle", { cx: "8", cy: "8", r: "3", stroke: "currentColor", "stroke-width": "1.35" }));
  sun.appendChild(svgEl("path", { d: "M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round" }));
  const moon = svgEl("svg", { id: "icon-moon", width: "15", height: "15", viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" });
  moon.appendChild(svgEl("path", { d: "M12.75 9.9A5.25 5.25 0 0 1 6.1 3.25a5.5 5.5 0 1 0 6.65 6.65z", stroke: "currentColor", "stroke-width": "1.35", "stroke-linejoin": "round" }));
  return [sun, moon];
}

function systemTheme(): "light" | "dark" {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyStoredTheme(value: string | null): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (value === "light" || value === "dark") {
    document.documentElement.dataset.theme = value;
    meta?.setAttribute("content", value);
  } else {
    delete document.documentElement.dataset.theme;
    meta?.setAttribute("content", "light dark");
  }
}

function toggleTheme(): void {
  const current =
    document.documentElement.dataset.theme === "dark" || document.documentElement.dataset.theme === "light"
      ? document.documentElement.dataset.theme
      : systemTheme();
  const next = current === "dark" ? "light" : "dark";
  const pref = next === systemTheme() ? null : next;
  try {
    if (pref) localStorage.setItem(THEME_STORAGE_KEY, pref);
    else localStorage.removeItem(THEME_STORAGE_KEY);
  } catch {
    // storage unavailable; still apply theme for this session
  }
  applyStoredTheme(pref);
}

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

let activeDirFilter = "all";
let activeQuery = "";

function rowMatchesFilter(row: Element): boolean {
  if (activeDirFilter !== "all" && !row.classList.contains(activeDirFilter)) return false;
  if (activeQuery && !(row.textContent ?? "").toLowerCase().includes(activeQuery)) return false;
  return true;
}

function updateLogCount(): void {
  const count = document.getElementById("logcount");
  const rows = document.getElementById("logrows");
  if (!count || !rows) return;
  if (activeDirFilter === "all" && !activeQuery) {
    count.textContent = `${rowCount} messages`;
    return;
  }
  let visible = 0;
  for (const child of Array.from(rows.children)) {
    if (!child.classList.contains("is-filtered")) visible++;
  }
  count.textContent = `${visible} / ${rowCount} messages`;
}

function applyLogFilter(): void {
  const rows = document.getElementById("logrows");
  if (!rows) return;
  for (const child of Array.from(rows.children)) {
    child.classList.toggle("is-filtered", !rowMatchesFilter(child));
  }
  updateLogCount();
}

function updateChecksSummary(
  total: number,
  passed = 0,
  failed = 0,
  info = 0,
  skipped = 0,
  pending = total,
): void {
  const summary = document.getElementById("checks-summary");
  if (!summary) return;
  summary.replaceChildren();
  summary.appendChild(el("span", {}, `${total} CHECKS`));
  if (passed > 0) summary.appendChild(el("span", { class: "sum-pass" }, `${passed} pass`));
  if (failed > 0) summary.appendChild(el("span", { class: "sum-fail" }, `${failed} fail`));
  if (info > 0) summary.appendChild(el("span", { class: "sum-info" }, `${info} info`));
  if (skipped > 0) summary.appendChild(el("span", { class: "sum-skip" }, `${skipped} skip`));
  if (pending > 0 && pending < total) {
    summary.appendChild(el("span", {}, `${pending} pending`));
  }
}

function buildPanel(config: HarnessConfig): void {
  document.head.appendChild(el("style", {}, CSS.trim()) as HTMLStyleElement);
  document.title = `mcp-app-debug - ${config.toolName}`;

  const header = el("header", { class: "topbar" });

  const left = el("div", { class: "topbar-left" });
  left.appendChild(createBrandMark());
  left.appendChild(el("span", { class: "brand-name" }, "mcp-app-debug"));
  left.appendChild(el("span", { class: "brand-sep", "aria-hidden": "true" }, "/"));
  left.appendChild(el("span", { class: "brand-sub" }, "HOST"));
  left.appendChild(el("span", { class: "brand-ver" }, `v${__APP_VERSION__}`));
  header.appendChild(left);

  const ctx = el("div", { class: "topbar-ctx", title: `${config.serverName} (${config.serverUrl}) | tool: ${config.toolName}` });
  const serverSeg = el("span", { class: "ctx-seg" });
  serverSeg.appendChild(el("span", { class: "ctx-k" }, "server"));
  serverSeg.appendChild(el("span", { class: "ctx-v" }, `${config.serverName} (${config.serverUrl})`));
  const toolSeg = el("span", { class: "ctx-seg" });
  toolSeg.appendChild(el("span", { class: "ctx-k" }, "tool"));
  toolSeg.appendChild(el("span", { class: "ctx-v" }, config.toolName));
  ctx.appendChild(serverSeg);
  ctx.appendChild(toolSeg);
  header.appendChild(ctx);

  const right = el("div", { class: "topbar-right" });
  const badge = el("span", { class: `badge ${config.mode}` }, `mode: ${config.mode}`);
  if (config.modeNote) badge.title = config.modeNote;
  right.appendChild(badge);
  if (config.profile) {
    right.appendChild(
      el("span", { class: "badge profile" }, `profile: ${config.profile.name}`),
    );
  }
  if (config.resource.html) {
    const remountBtn = el(
      "button",
      { id: "btn-remount", class: "bar-btn", type: "button", title: "Unmount and remount instance #1 carrying saved viewState" },
      "Remount",
    );
    right.appendChild(remountBtn);
  }
  const shortcutsBtn = el(
    "button",
    {
      id: "shortcuts-toggle",
      class: "icon-btn",
      type: "button",
      "aria-label": "Keyboard shortcuts",
      "aria-expanded": "false",
      "aria-controls": "shortcuts-popover",
      title: "Keyboard shortcuts (?)",
    },
    "?",
  );
  right.appendChild(shortcutsBtn);
  const themeBtn = el(
    "button",
    { id: "theme-toggle", class: "icon-btn", type: "button", "aria-label": "Switch light/dark theme", title: "Switch light/dark theme" },
  );
  const [sunIcon, moonIcon] = createThemeIcons();
  themeBtn.appendChild(sunIcon);
  themeBtn.appendChild(moonIcon);
  themeBtn.addEventListener("click", toggleTheme);
  right.appendChild(themeBtn);
  header.appendChild(right);
  document.body.appendChild(header);

  const checks = el("div", { id: "checks" });
  const chipList = [
    ...CHECK_TITLES,
    ...(config.profile ? PROFILE_CHECK_TITLES : []),
    ...(config.aggregatorPrefix ? [AGGREGATOR_CHECK_TITLE] : []),
    ...(config.profile ? [CSP_PROBE_CHECK_TITLE] : []),
  ];
  checks.appendChild(el("div", { class: "checks-summary", id: "checks-summary" }));
  for (const [id, label] of chipList) {
    const chip = el("div", { class: "chip", id: `chip-${id}`, title: "pending…" });
    chip.appendChild(el("span", { class: "dot", "aria-hidden": "true" }));
    chip.appendChild(el("span", {}, label));
    checks.appendChild(chip);
  }
  document.body.appendChild(checks);
  updateChecksSummary(chipList.length);

  const main = el("main");
  const card = el("section", { id: "appcard" });
  const stageHead = el("div", { class: "stage-head" });
  stageHead.appendChild(el("h2", { class: "sec-title" }, "01 / Sandbox stage"));
  stageHead.appendChild(el("span", { class: "stage-meta" }, "ISOLATED IFRAME · LIGHT CONTEXT"));
  card.appendChild(stageHead);
  card.appendChild(el("div", { id: "frameholder" }));
  main.appendChild(card);

  const panel = el("aside", { id: "logpanel" });
  const logHeader = el("div", { id: "logheader" });
  logHeader.appendChild(el("h2", { class: "sec-title" }, "02 / Protocol log"));
  logHeader.appendChild(el("span", { id: "logcount" }, "0 messages"));
  panel.appendChild(logHeader);

  const logToolbar = el("div", { class: "log-toolbar" });
  const filterInput = el("input", {
    id: "log-filter",
    class: "log-filter",
    type: "search",
    placeholder: "Filter method or payload (/)",
    "aria-label": "Filter protocol log",
  }) as HTMLInputElement;
  filterInput.addEventListener("input", () => {
    activeQuery = filterInput.value.trim().toLowerCase();
    applyLogFilter();
  });
  logToolbar.appendChild(filterInput);

  const seg = el("div", { class: "seg-bar", role: "group", "aria-label": "Filter direction" });
  for (const [val, label, title] of [
    ["all", "All", "Show all messages"],
    ["host-app", "→", "Host to app"],
    ["app-host", "←", "App to host"],
    ["error", "Err", "Errors only"],
  ]) {
    const opt = el(
      "button",
      {
        type: "button",
        class: val === "all" ? "seg-opt active" : "seg-opt",
        "data-dir": val,
        "aria-pressed": val === "all" ? "true" : "false",
        "aria-label": title,
        title,
      },
      label,
    );
    opt.addEventListener("click", () => {
      activeDirFilter = val;
      for (const b of Array.from(seg.querySelectorAll(".seg-opt"))) {
        const isActive = b.getAttribute("data-dir") === val;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-pressed", String(isActive));
      }
      applyLogFilter();
    });
    seg.appendChild(opt);
  }
  logToolbar.appendChild(seg);
  panel.appendChild(logToolbar);

  panel.appendChild(el("div", { id: "logrows" }));
  main.appendChild(panel);
  document.body.appendChild(main);

  const popover = el("div", {
    id: "shortcuts-popover",
    class: "shortcuts-popover hidden",
    role: "dialog",
    "aria-label": "Keyboard shortcuts",
  });
  popover.appendChild(el("h2", {}, "Keyboard shortcuts"));
  for (const [keys, desc] of [
    ["/", "Focus log filter"],
    ["?", "Toggle shortcuts"],
    ["Esc", "Clear filter / close"],
  ]) {
    const row = el("div", { class: "shortcut-row" });
    row.appendChild(el("span", {}, desc));
    row.appendChild(el("kbd", {}, keys));
    popover.appendChild(row);
  }
  document.body.appendChild(popover);

  const setShortcutsOpen = (open: boolean): void => {
    popover.classList.toggle("hidden", !open);
    shortcutsBtn.setAttribute("aria-expanded", String(open));
  };
  shortcutsBtn.addEventListener("click", () => setShortcutsOpen(popover.classList.contains("hidden")));
  document.addEventListener("click", (e) => {
    if (popover.classList.contains("hidden")) return;
    const t = e.target as Node | null;
    if (t && !popover.contains(t) && !shortcutsBtn.contains(t)) setShortcutsOpen(false);
  });
  window.addEventListener("storage", (e) => {
    if (e.key === THEME_STORAGE_KEY) applyStoredTheme(e.newValue);
  });
  window.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement | null;
    const typing =
      target?.tagName === "INPUT" ||
      target?.tagName === "TEXTAREA" ||
      target?.tagName === "SELECT" ||
      target?.isContentEditable;
    if (e.key === "Escape") {
      if (!popover.classList.contains("hidden")) {
        setShortcutsOpen(false);
        return;
      }
      if (activeQuery || document.activeElement === filterInput) {
        filterInput.value = "";
        activeQuery = "";
        applyLogFilter();
        filterInput.blur();
      }
      return;
    }
    if (typing) return;
    if (e.key === "/") {
      e.preventDefault();
      filterInput.focus();
      filterInput.select();
    } else if (e.key === "?") {
      e.preventDefault();
      setShortcutsOpen(popover.classList.contains("hidden"));
    }
  });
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
  if (!rowMatchesFilter(row)) row.classList.add("is-filtered");
  const nearBottom = rows.scrollTop + rows.clientHeight >= rows.scrollHeight - 40;
  rows.appendChild(row);
  rowCount++;
  while (rows.childElementCount > 600) rows.firstElementChild?.remove();
  if (nearBottom) rows.scrollTop = rows.scrollHeight;
  updateLogCount();
}

/** Append locally AND forward to the Node harness. */
function log(entry: LogEntry): void {
  appendRow(entry);
  try {
    window.__mcpLog(entry);
  } catch {
    // binding unavailable (page opened outside harness); panel still works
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
    chip.title = `${status.toUpperCase()}: ${c.detail}`;
  }
  const allChips = Array.from(document.querySelectorAll("#checks .chip"));
  const passed = allChips.filter((el) => el.classList.contains("pass")).length;
  const failed = allChips.filter((el) => el.classList.contains("fail")).length;
  const info = allChips.filter((el) => el.classList.contains("info")).length;
  const skipped = allChips.filter((el) => el.classList.contains("skip")).length;
  const resolved = passed + failed + info + skipped;
  updateChecksSummary(allChips.length, passed, failed, info, skipped, Math.max(0, allChips.length - resolved));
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
 * the host knows a tool by; this is the one thing that survives a namespacing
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
    holder.classList.add("has-error");
    holder.appendChild(
      el("div", { id: "appmsg" },
        `UI resource could not be loaded: nothing to render.\n${config.resource.error ?? ""}` +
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

  // strict mode: no optional handlers registered, capabilities {}. App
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
      const expectedJson = canonicalJson(expectedViewState);
      const expectedBytes = expectedViewState === null ? 0 : utf8Bytes(JSON.stringify(expectedViewState));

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
          ? sawInitResult && canonicalJson(observedViewState ?? null) === expectedJson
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

/** Manual proxy handlers; the Node side holds the real MCP client. */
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
    // not a result; Protocol turns a thrown `code` into exactly that frame.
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
    ctx.viewStateByInstance.set(ctx.instance, state);
    const bytes = state === null ? 0 : utf8Bytes(JSON.stringify(state));
    const status = state === null ? "cleared" : "saved";
    log({
      ts: now(),
      dir: "event",
      kind: "event",
      method: "ui-set-view-state",
      marker: "ui-set-view-state",
      payload: state === null ? "viewState cleared (0 bytes)" : `viewState saved (${bytes} bytes)`,
      data: { status, bytes, hasState: state !== null },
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
        // Real hosts deliver error results too; check 8 judges isError itself.
        await bridge.sendToolResult(plantNonce(result2, profile.instanceNonces[0]));
      }
    } else {
      log({
        ts: now(), dir: "event", kind: "event", method: "second-tool-result-withheld",
        payload: `profile ${profile.name}: redeliversToolResult=false, tool-result #2 not delivered (ext-apps#750 symptom 1)`,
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

  // Fresh resources/read: a singleton ui:// resource surfaces here.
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
