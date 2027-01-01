/**
 * Playwright browser harness: serves the host page + sandbox on two local
 * origins, proxies MCP traffic between the page's AppBridge and the Node MCP
 * client, collects the protocol log, and evaluates the 7 checks.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "playwright";
import { ToolSchema } from "@modelcontextprotocol/core";
import {
  buildReport,
  evaluateAggregatorCheck,
  evaluateChecks,
  evaluateCspProbeCheck,
  evaluateProfileChecks,
} from "./checks.js";
import {
  buildCspHeader,
  isCspProbeUrl,
  planCspProbes,
  scanMetaCspForFrameAncestors,
  type CspProbeTarget,
  type ResourceCsp,
} from "./csp.js";
import { PROBE_RESOURCE_URI } from "./host-checks.js";
import { isUnknownNamespaceError, UNKNOWN_NAMESPACE_CODE } from "./mcp/aggregator.js";
import {
  CassetteRecorder,
  hasActiveFaults,
  type FaultConfig,
  type FaultEvent,
  type PostMessageDirection,
} from "./mcp/cassette.js";
import { callToolWithId } from "./mcp/connect.js";
import type { ProfileDescriptor } from "./profiles/index.js";
import {
  connectToServer,
  fetchUiResource,
  findUiTools,
  getToolDefaults,
  targetLabel,
  type ConnectTarget,
  type ProtocolChoice,
  type ServerConnection,
} from "./mcp.js";
import type { CheckReport, CheckResult, HarnessConfig, HarnessState, LogEntry } from "./types.js";
import { summarizeRpcError, truncatePayload } from "./types.js";

export interface HostOptions {
  connect: ConnectTarget;
  protocol: ProtocolChoice;
  tool?: string;
  args?: string;
  /** initial McpUiHostContext.viewState object seeded before ui/initialize */
  initialViewState?: Record<string, unknown>;
  /** unmount and remount instance #1 carrying saved viewState */
  remount?: boolean;
  mode: "trusted" | "strict";
  modeNote?: string;
  timeoutSec: number;
  fullWindow: boolean;
  json: boolean;
  headless: boolean;
  interact: boolean;
  click?: string;
  screenshot?: string;
  video?: string;
  logFile?: string;
  /** active host profile — enables checks 8-10; absent = 0.5.0 behaviour */
  profile?: ProfileDescriptor;
  /** tool-name rewrite prefix (--aggregator, or a descriptor's
   * toolNameRewrite) — enables check 11 */
  aggregatorPrefix?: string;
  /** write recorded McpConn + postMessage cassette to this JSON or JSONL path */
  recordCassette?: string;
  /** deterministic fault injection config for McpConn and postMessage lanes */
  faultConfig?: FaultConfig;
  /** reuse an existing Playwright BrowserContext (e.g. during ddmin bisection) */
  sharedContext?: BrowserContext;
}

export type ScanOutcome =
  | { kind: "report"; report: CheckReport; entries: LogEntry[] }
  | { kind: "error"; code: 1 | 2 };

const isTTY = process.stderr.isTTY ?? false;
const color = (code: number, s: string) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const DIR_FMT: Record<string, (s: string) => string> = {
  "host→app": (s) => color(34, s),
  "app→host": (s) => color(32, s),
  server: (s) => color(35, s),
  event: (s) => color(33, s),
  error: (s) => color(31, s),
};
const DIR_ARROW: Record<string, string> = {
  "host→app": "->", "app→host": "<-", server: "*", event: ".", error: "x",
};

function printEntry(entry: LogEntry): void {
  const fmt = DIR_FMT[entry.dir] ?? ((s: string) => s);
  const ts = `+${String(Math.round(entry.ts)).padStart(6, " ")}ms`;
  const head = `${DIR_ARROW[entry.dir] ?? "."} ${(entry.kind + "        ").slice(0, 9)}${entry.method ?? (entry.id !== undefined ? `(response id ${entry.id})` : "")}`;
  process.stderr.write(`  ${color(90, ts)} ${fmt(head)} ${color(90, entry.payload ?? "")}\n`);
}

export const DEFAULT_VIEWPORT = { width: 1440, height: 900 };

/**
 * Launch Chromium; on the "browser not downloaded" first-run error, run
 * Playwright's own installer and retry once. Installer output goes to stderr
 * so --json stdout stays machine-parseable.
 */
export async function launchChromium(headless: boolean): Promise<Browser> {
  try {
    return await chromium.launch({ headless });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/Executable doesn't exist|playwright install/i.test(msg)) throw e;
    process.stderr.write(
      `\n${color(36, "Chromium is not installed yet — downloading it now (one-time, ~150 MB)…")}\n`,
    );
    const require = createRequire(import.meta.url);
    const cliPath = path.join(path.dirname(require.resolve("playwright/package.json")), "cli.js");
    const exit = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, "install", "chromium"], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      child.stdout!.on("data", (d) => process.stderr.write(d));
      child.on("error", reject);
      child.on("exit", (code) => resolve(code ?? 1));
    });
    if (exit !== 0) throw new Error(`"playwright install chromium" exited with code ${exit}`);
    return await chromium.launch({ headless });
  }
}

async function serveOnLocalhost(
  handler: http.RequestListener,
): Promise<{ server: http.Server; origin: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}` };
}

export async function runDebugHost(opts: HostOptions): Promise<number> {
  const out = await runScanOnce(opts);
  if (out.kind === "error") return out.code;
  return out.report.failed > 0 ? 1 : 0;
}

export async function runScanOnce(opts: HostOptions): Promise<ScanOutcome> {
  const state: HarnessState = {
    mode: opts.mode,
    resourceUriValid: false,
    resourceOk: false,
    cspViolations: [],
    appToolCalls: [],
    appToolCallAttempts: 0,
    ...(opts.remount ? { remount: { requested: true } } : {}),
  };
  const serverLabel = targetLabel(opts.connect);
  // only HTTP targets have a URL for hosts to derive an app origin from
  state.serverEndpoint = opts.connect.kind === "http" ? opts.connect.url : undefined;
  // Every entry (both Node- and page-originated) for --log-file export.
  const allEntries: LogEntry[] = [];
  const emit = (entry: LogEntry) => {
    printEntry(entry);
    allEntries.push(entry);
  };
  // Server-phase entries emitted before the page exists, replayed in the panel.
  const backlog: LogEntry[] = [];
  const early = (entry: LogEntry) => {
    emit(entry);
    backlog.push(entry);
  };
  let nodeEpoch = Date.now();
  const recorder = opts.recordCassette
    ? new CassetteRecorder({
        serverLabel,
        mode: opts.mode,
        ...(opts.profile ? { profile: opts.profile.name } : {}),
      })
    : undefined;

  const logMcpFault = (ev: FaultEvent) => {
    early({
      ts: Math.max(0, Date.now() - nodeEpoch),
      dir: "event",
      kind: "event",
      method: "fault-injected",
      payload: truncatePayload(`mcp ${ev.method ?? "(call)"} -> ${ev.action} (${ev.detail})`),
    });
  };

  /* ---- 1. connect to the MCP server (Node side), negotiating the revision */
  process.stderr.write(`\nmcp-app-debug — connecting to ${serverLabel}\n\n`);
  let conn: ServerConnection;
  try {
    conn = await connectToServer(
      opts.connect,
      opts.protocol,
      (message) =>
        early({ ts: 0, dir: "server", kind: "event", method: "negotiate", payload: message }),
      opts.aggregatorPrefix,
      recorder || hasActiveFaults(opts.faultConfig)
        ? {
            recorder,
            faults: opts.faultConfig,
            onFault: logMcpFault,
          }
        : undefined,
    );
  } catch (e) {
    process.stderr.write(`${color(31, "x connection failed:")} ${e instanceof Error ? e.message : e}\n`);
    return { kind: "error", code: 2 };
  }
  if (!state.serverEndpoint && conn.cassetteMetadata && /^https?:\/\//i.test(conn.cassetteMetadata.serverLabel)) {
    state.serverEndpoint = conn.cassetteMetadata.serverLabel;
  }
  state.negotiated = conn.mcp.negotiated;
  early({
    ts: 0, dir: "server", kind: "event", method: "connected",
    payload:
      `${conn.serverName} via ${conn.transportKind}, ${conn.tools.length} tool(s), ` +
      `protocol ${conn.mcp.negotiated.revision} (via ${conn.mcp.negotiated.via})`,
  });

  /* ---- 2. pick the tool */
  const uiTools = findUiTools(conn.tools);
  // Under --aggregator the tool list carries rewritten names, so --tool is
  // matched on either spelling: advertise() leaves an already-prefixed name be.
  const wanted = opts.tool && conn.aggregator ? conn.aggregator.advertise(opts.tool) : opts.tool;
  let chosen = wanted
    ? uiTools.find((t) => t.tool.name === wanted)
    : uiTools[0];
  if (wanted && !chosen) {
    const plain = conn.tools.find((t) => t.name === wanted);
    if (!plain) {
      process.stderr.write(
        `${color(31, "x")} tool "${opts.tool}" not found. Server tools: ${conn.tools.map((t) => t.name).join(", ") || "(none)"}\n`,
      );
      return { kind: "error", code: 2 };
    }
    chosen = { tool: plain, resourceUri: undefined };
  }
  if (!chosen) {
    process.stderr.write(
      `${color(31, "x")} no tool on this server declares _meta.ui.resourceUri.\n` +
        `  Server tools: ${conn.tools.map((t) => t.name).join(", ") || "(none)"}\n` +
        `  This is itself the diagnosis: a client has no MCP App to render for this server.\n`,
    );
    return { kind: "error", code: 1 };
  }

  const tool = chosen.tool;
  state.toolMeta = tool._meta as Record<string, unknown> | undefined;
  if (conn.aggregator) {
    const agg = conn.aggregator;
    state.aggregator = {
      prefix: agg.prefix,
      separator: agg.separator,
      advertised: tool.name,
      upstream: agg.upstream(tool.name) ?? tool.name,
      appCalls: [],
      listedViaBridge: false,
    };
  }
  state.resourceUri = chosen.resourceUri ?? (tool._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri;
  state.resourceUriValid = !!chosen.resourceUri;
  if (chosen.uriError) state.resourceError = chosen.uriError;
  early({
    ts: 0, dir: "server", kind: "event", method: "tool-selected",
    payload: `${tool.name} -> ${state.resourceUri ?? "(no ui resource)"}`,
  });

  /* ---- 3. fetch the ui:// resource */
  let html: string | null = null;
  let resourceCsp: ResourceCsp | undefined;
  let permissions: unknown;
  let availableDisplayModes: unknown;
  let preferredDisplayMode: unknown;
  let prefersBorder: unknown;
  if (chosen.resourceUri) {
    const fetched = await fetchUiResource(conn, chosen.resourceUri);
    state.resourceOk = fetched.ok;
    state.resourceMime = fetched.mimeType;
    state.resourceBytes = fetched.bytes;
    state.resourceError = fetched.error;
    state.resourceCsp = fetched.csp;
    state.resourceDomain = fetched.domain;
    state.resourcePermissions = fetched.permissions;
    state.resourceAvailableDisplayModes = fetched.availableDisplayModes;
    state.resourcePreferredDisplayMode = fetched.preferredDisplayMode;
    state.resourcePrefersBorder = fetched.prefersBorder;
    resourceCsp = fetched.csp as ResourceCsp | undefined;
    permissions = fetched.permissions;
    availableDisplayModes = fetched.availableDisplayModes;
    preferredDisplayMode = fetched.preferredDisplayMode;
    prefersBorder = fetched.prefersBorder;
    if (fetched.html !== undefined && fetched.ok) {
      html = fetched.html;
      state.metaCspIssue = scanMetaCspForFrameAncestors(html);
    }
    const modeDetail =
      fetched.availableDisplayModes !== undefined
        ? `, displayModes=${truncatePayload(fetched.availableDisplayModes)}`
        : "";
    early({
      ts: 0, dir: "server", kind: "event", method: "resources/read",
      payload: fetched.ok
        ? `${fetched.mimeType}, ${fetched.bytes} bytes${fetched.csp ? `, csp=${truncatePayload(fetched.csp)}` : ""}${modeDetail}`
        : `FAILED: ${fetched.error}`,
    });
  }

  let toolArgs: Record<string, unknown>;
  try {
    toolArgs = opts.args ? JSON.parse(opts.args) : getToolDefaults(tool);
  } catch (e) {
    process.stderr.write(`${color(31, "x")} --args is not valid JSON: ${e}\n`);
    return { kind: "error", code: 2 };
  }
  if (recorder) {
    recorder.setMetadata({ toolName: tool.name, toolArgs });
  }

  /* ---- 4. local servers (host + sandbox on distinct origins) */
  const webDir = new URL("./web/", import.meta.url);
  const [hostPageHtml, hostPageJs, sandboxHtml, sandboxJs] = await Promise.all([
    readFile(new URL("host-page.html", webDir), "utf-8"),
    readFile(new URL("host-page.js", webDir), "utf-8"),
    readFile(new URL("sandbox.html", webDir), "utf-8"),
    readFile(new URL("sandbox.js", webDir), "utf-8"),
  ]);

  // Profile mode: the CSP base and the sandbox tokens come from the active
  // descriptor. frame-ancestors 'self' translates to the host page's origin,
  // which is only known after the host server starts — hence the closure.
  let hostOriginForCsp: string | undefined;
  const cspHeader = () =>
    buildCspHeader(
      resourceCsp,
      opts.profile?.csp,
      hostOriginForCsp,
      opts.profile?.appliesResourceCsp ?? true,
    );
  const sandbox = await serveOnLocalhost((req, res) => {
    if (req.url?.startsWith("/sandbox.html") || req.url === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": cspHeader(),
        "Cache-Control": "no-cache, no-store, must-revalidate",
      });
      res.end(sandboxHtml);
    } else if (req.url?.startsWith("/sandbox.js")) {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(sandboxJs);
    } else {
      res.writeHead(404).end();
    }
  });

  // Profile mode: pre-compute what the page needs for checks 8 and 9.
  let profileConfig: HarnessConfig["profile"];
  let cspProbeTargets: CspProbeTarget[] = [];
  if (opts.profile) {
    const p = opts.profile;
    const varied = deriveSecondArgs(tool, toolArgs);
    state.secondCall = varied
      ? { label: varied.label }
      : { skipped: "tool is not argument-sensitive — it has no input property to vary between calls" };
    state.instance2 = { leaksOn1: 0, leaksOn2: 0 };
    if (p.maxConcurrentInstances < 2) {
      state.instance2.skipped = `profile ${p.name} mounts at most 1 concurrent instance`;
    }
    const plan = planCspProbes(resourceCsp);
    state.cspProbe = {
      pending: plan.targets.length > 0,
      appliesResourceCsp: p.appliesResourceCsp,
      results: [],
      invalid: plan.invalid,
      capped: plan.capped,
      requestsSeen: 0,
      requestsFulfilled: 0,
      requestsBlocked: 0,
      ...(plan.nothing ? { skipped: plan.nothing } : {}),
    };
    cspProbeTargets = plan.targets;
    profileConfig = {
      name: p.name,
      sandbox: p.sandboxTokens.join(" "),
      redeliversToolResult: p.redeliversToolResult,
      mountSecondInstance: p.maxConcurrentInstances >= 2,
      secondToolArgs: varied?.args ?? null,
      secondToolLabel: varied?.label,
      instanceNonces: [randomBytes(8).toString("hex"), randomBytes(8).toString("hex")],
    };
  }

  const cassetteConfig =
    recorder || hasActiveFaults(opts.faultConfig)
      ? {
          ...(recorder ? { record: true } : {}),
          ...(hasActiveFaults(opts.faultConfig) ? { faults: opts.faultConfig } : {}),
        }
      : undefined;

  const config: HarnessConfig = {
    serverUrl: serverLabel,
    serverName: conn.serverName,
    toolName: tool.name,
    toolTitle: tool.title,
    toolArgs,
    // Validate legacy SDK tools against the schema required by the v2 bridge.
    toolDefinition: ToolSchema.parse(tool),
    aggregatorPrefix: conn.aggregator?.prefix,
    ...(cassetteConfig ? { cassette: cassetteConfig } : {}),
    mode: opts.mode,
    modeNote: opts.modeNote,
    profile: profileConfig,
    sandboxUrl: `${sandbox.origin}/sandbox.html`,
    resource: {
      uri: state.resourceUri ?? "(none)",
      html,
      mimeType: state.resourceMime,
      csp: resourceCsp,
      permissions,
      availableDisplayModes,
      preferredDisplayMode,
      prefersBorder,
      error: state.resourceError,
    },
    ...(opts.initialViewState !== undefined ? { initialViewState: opts.initialViewState } : {}),
    ...(opts.remount ? { remount: true } : {}),
    serverCapabilities: conn.mcp.getServerCapabilities(),
    backlog,
  };

  const host = await serveOnLocalhost((req, res) => {
    if (req.url === "/" || req.url?.startsWith("/index")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(hostPageHtml);
    } else if (req.url?.startsWith("/host-page.js")) {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(hostPageJs);
    } else if (req.url?.startsWith("/config")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(config));
    } else if (req.url?.startsWith("/favicon")) {
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  });
  hostOriginForCsp = host.origin;

  /* ---- 5. Playwright */
  let browser: Browser | undefined;
  const viewport = DEFAULT_VIEWPORT;
  let videoTmpDir: string | undefined;
  let videoContext: Awaited<ReturnType<Browser["newContext"]>> | undefined;
  let page: Page;
  if (opts.sharedContext && !opts.video) {
    page = await opts.sharedContext.newPage();
  } else {
    try {
      browser = await launchChromium(opts.headless);
    } catch (e) {
      process.stderr.write(
        `${color(31, "x could not launch Chromium:")} ${e instanceof Error ? e.message : e}\n` +
          `  Try manually: ${color(36, "npx playwright install chromium")}\n`,
      );
      sandbox.server.close();
      host.server.close();
      return { kind: "error", code: 2 };
    }
    if (opts.video) {
      videoTmpDir = await mkdtemp(path.join(tmpdir(), "mcp-app-debug-video-"));
      videoContext = await browser.newContext({
        viewport,
        recordVideo: { dir: videoTmpDir, size: viewport },
      });
      page = await videoContext.newPage();
    } else {
      page = await browser.newPage({ viewport });
    }
  }

  let pageClosed = false;
  page.on("close", () => { pageClosed = true; });

  // Check 12's probes are answered here and never leave the machine: the check
  // asks whether the sandbox POLICY let the request out, not whether the origin
  // exists.
  const probeAnswered = new Set<string>();
  if (state.cspProbe) {
    const probe = state.cspProbe;
    page.on("request", (req) => {
      if (isCspProbeUrl(req.url())) probe.requestsSeen++;
    });
    // Chromium reports a CSP-blocked image as request + requestfailed("csp"):
    // the event fires but no socket is opened, so it is not an escape. A
    // blocked fetch() is not reported at this layer at all.
    page.on("requestfailed", (req) => {
      const why = req.failure()?.errorText ?? "";
      if (isCspProbeUrl(req.url()) && /csp|blocked/i.test(why)) probe.requestsBlocked++;
    });
    await page.route(
      (url) => isCspProbeUrl(url),
      async (route) => {
        const req = route.request();
        probe.requestsFulfilled++;
        probeAnswered.add(
          probeKey(req.resourceType() === "image" ? "resource" : "connect", req.url()),
        );
        // A bare 204 would still fail the fetch() half on CORS, which reads in
        // the log like a block; allowing the origin keeps the two halves alike.
        await route.fulfill({
          status: 204,
          headers: { "access-control-allow-origin": "*" },
        });
      },
    );
  }
  // Check 12 provokes its own violations, and they are its evidence, not the
  // app's. Classified here so the log entry carries the answer and check 2's
  // verdict and evidence can never disagree about the same violation.
  const declaredConnectOrigins = new Set(
    (resourceCsp?.connectDomains ?? []).flatMap((d) => {
      try {
        return [new URL(d).origin];
      } catch {
        return [];
      }
    }),
  );
  const isProbeViolation = (v: Record<string, unknown>): boolean => {
    const uri = String(v.blockedURI ?? "");
    if (
      state.resourceUri === PROBE_RESOURCE_URI &&
      (uri.endsWith("/undeclared-egress") ||
        (/^http:\/\/127\.0\.0\.1:\d+$/.test(uri) &&
          String(v.violatedDirective ?? "").startsWith("connect-src") &&
          !declaredConnectOrigins.has(uri)))
    ) {
      return true;
    }
    if (isCspProbeUrl(uri)) return true;
    // CSP permits a cross-origin report truncated to the origin. Only while the
    // probe is in flight: matching the origin alone would swallow a real block
    // on a declared origin and leave check 2 silent about it.
    return state.cspProbe?.pending === true && cspProbeTargets.some((t) => uri === t.origin);
  };

  const pushToPanel = (entry: LogEntry) => {
    if (pageClosed) return;
    page
      .evaluate(
        (e) => (globalThis as { __appendLog?: (x: unknown) => void }).__appendLog?.(e),
        entry,
      )
      .catch(() => {});
  };
  // Checks 8-10 only have a meaningful verdict once their probe has finished;
  // before that the panel leaves the chip pending rather than flashing a red
  // "no second tool-result yet".
  const resolvedProfileChecks = (): Set<string> => {
    const done = new Set<string>();
    const sc = state.secondCall;
    if (sc && (sc.skipped !== undefined || sc.withheld === true ||
        sc.deliveredAt !== undefined || sc.resultIsError === true)) {
      done.add("tool-result-redelivery");
    }
    const i2 = state.instance2;
    if (i2 && (i2.skipped !== undefined || i2.uiInitializeRespondedAt !== undefined)) {
      done.add("multi-instance-isolation");
    }
    if (state.navProbe) done.add("external-navigation");
    return done;
  };

  const pushChecks = (done: boolean) => {
    if (pageClosed) return;
    // The panel shows chips 8-10 too, so they must be evaluated live — not
    // only once at buildReport time.
    let checks = evaluateChecks(state, opts.profile);
    if (opts.profile) {
      const profileChecks = evaluateProfileChecks(state, opts.profile, opts.timeoutSec);
      const resolved = resolvedProfileChecks();
      checks = [
        ...checks,
        ...(done ? profileChecks : profileChecks.filter((c) => resolved.has(c.id))),
      ];
    }
    // Chip 11 waits for the app to address a name, so a run that has not
    // called a tool yet shows pending rather than flashing SKIP (the same rule
    // the profile chips follow).
    const aggregatorCheck = evaluateAggregatorCheck(state);
    if (aggregatorCheck && (done || (state.aggregator?.appCalls.length ?? 0) > 0)) {
      checks = [...checks, aggregatorCheck];
    }
    const cspProbeCheck = evaluateCspProbeCheck(state);
    if (cspProbeCheck && (done || !state.cspProbe?.pending)) {
      checks = [...checks, cspProbeCheck];
    }
    page
      .evaluate(
        (arg: { cs: CheckResult[]; d: boolean }) =>
          (globalThis as { __setChecks?: (cs: unknown, d: boolean) => void }).__setChecks?.(
            arg.cs,
            arg.d,
          ),
        { cs: checks, d: done },
      )
      .catch(() => {});
  };
  const note = (method: string, payload?: string, dir: LogEntry["dir"] = "event") => {
    const entry: LogEntry = { ts: Date.now() - nodeEpoch, dir, kind: "event", method, payload };
    emit(entry);
    pushToPanel(entry);
  };

  let remountTriggered = false;
  let remountTimer: ReturnType<typeof setTimeout> | undefined;
  const maybeRemount = () => {
    if (!opts.remount || remountTriggered || pageClosed) return;
    remountTriggered = true;
    remountTimer = setTimeout(() => {
      remountTimer = undefined;
      if (pageClosed) return;
      page
        .evaluate(() => (globalThis as { __mcpRemount?: () => Promise<void> }).__mcpRemount?.())
        .catch((e) => {
          state.remount = {
            requested: true,
            completed: true,
            error: e instanceof Error ? e.message : String(e),
          };
          pushChecks(false);
        });
    }, 300);
  };

  let navProbeStarted = false;
  const maybeNavProbe = () => {
    if (navProbeStarted || !opts.profile) {
      maybeRemount();
      return;
    }
    navProbeStarted = true;
    runNavProbe(page, sandbox.origin, state, note, opts.profile.popupsAllowed)
      .catch((e) => {
        state.navProbe ??= {
          popupsAllowed: opts.profile!.popupsAllowed,
          error: `navigation probe failed: ${e}`,
        };
      })
      .finally(() => {
        pushChecks(false);
        maybeRemount();
      });
  };

  let cspProbeStarted = false;
  const maybeCspProbe = () => {
    const probe = state.cspProbe;
    if (cspProbeStarted || !probe || !probe.pending) return;
    cspProbeStarted = true;
    // Fire and forget: checks 1-11 are evaluated continuously and never wait
    // on this. Only the end of the observation window does (profileResolved).
    runCspProbe(page, sandbox.origin, cspProbeTargets, probeAnswered, probe, note)
      .catch((e) => {
        probe.skipped = `CSP origin probe failed: ${e instanceof Error ? e.message : e}`;
      })
      .finally(() => {
        probe.pending = false;
        pushChecks(false);
      });
  };

  let interactStarted = false;
  const maybeInteract = () => {
    if (interactStarted) return;
    interactStarted = true;
    // Check 10 runs only after auto-interact has finished, so its injected
    // controls can never be what auto-interact clicks.
    setTimeout(() => {
      if (!opts.interact) return maybeNavProbe();
      autoInteract(page, sandbox.origin, opts.click, state, note)
        .catch(() => {})
        .finally(() => maybeNavProbe());
    }, 1500);
  };

  if (recorder) {
    await page.exposeBinding(
      "__mcpCassetteFrame",
      (source, frame: { dir: PostMessageDirection; instance: number; message: unknown }) => {
        if (source.frame !== page.mainFrame()) return;
        recorder.recordPostMessage(frame.dir, frame.message, frame.instance ?? 1);
      },
    );
  }

  // page -> node: protocol log entries (also markers for checks)
  await page.exposeBinding("__mcpLog", (source, entry: LogEntry) => {
    if (source.frame !== page.mainFrame()) return;
    if (entry.marker === "csp-violation" && entry.data && isProbeViolation(entry.data)) {
      entry.probe = true;
    }
    emit(entry);
    if (entry.dir === "app→host" && entry.kind === "request" && entry.method === "tools/call") {
      state.appToolCallAttempts++;
    }
    const inst2 = entry.instance === 2;
    const isRemount = entry.remount === true;
    switch (entry.marker) {
      case "html-injected":
        if (inst2) { if (state.instance2) state.instance2.mountedAt = entry.ts; }
        else if (!isRemount) state.htmlInjectedAt = entry.ts;
        break;
      case "ui-initialize":
        if (!inst2 && !isRemount) {
          state.uiInitializeAt = entry.ts;
          const initData = entry.data as {
            viewToolsCapability?: Record<string, unknown>;
            deprecatedAppDisplayModes?: unknown;
          } | undefined;
          if (initData?.viewToolsCapability) state.viewToolsCapability = initData.viewToolsCapability;
          if (initData && "deprecatedAppDisplayModes" in initData) {
            state.deprecatedAppDisplayModes = initData.deprecatedAppDisplayModes;
          }
        }
        break;
      case "view-tools-changed":
        if (!inst2) state.viewToolChanges = (state.viewToolChanges ?? 0) + 1;
        break;
      case "ui-set-view-state":
        if (!inst2) {
          const d = (entry.data ?? {}) as { status?: string; bytes?: number };
          if (d.status === "cleared") {
            state.viewStateClears = (state.viewStateClears ?? 0) + 1;
            state.viewStateCurrentPresent = false;
            state.viewStateLastBytes = 0;
          } else {
            state.viewStateSaves = (state.viewStateSaves ?? 0) + 1;
            state.viewStateCurrentPresent = true;
            state.viewStateLastBytes = typeof d.bytes === "number" ? d.bytes : null;
          }
        }
        break;
      case "ui-view-state-remount": {
        const d = (entry.data ?? {}) as {
          completed?: boolean;
          restoredMatches?: boolean;
          restoredBytes?: number | null;
          hasState?: boolean;
          error?: string;
        };
        state.remount = { requested: state.remount?.requested ?? false, ...d };
        break;
      }
      case "inner-navigated": {
        const d = (entry.data ?? {}) as { reason?: string; to?: string };
        state.sandboxNavigation ??= {
          reason: d.reason ?? "navigation",
          ...(d.to ? { to: d.to } : {}),
          at: entry.ts,
        };
        break;
      }
      case "ui-initialize-response": {
        const err = entry.data as { code?: number; message?: string } | undefined;
        const rejection = err ? summarizeRpcError(err.code, err.message) : undefined;
        if (inst2) {
          if (state.instance2) {
            state.instance2.uiInitializeRespondedAt = entry.ts;
            state.instance2.uiInitializeError = rejection;
          }
        } else if (!isRemount) {
          state.uiInitializeRespondedAt = entry.ts;
          state.uiInitializeError = rejection;
        }
        break;
      }
      case "ui-ready":
        if (inst2) {
          if (state.instance2) state.instance2.readyAt = entry.ts;
        } else if (!isRemount) {
          state.uiReadyAt = entry.ts;
          maybeCspProbe();
          maybeInteract();
        }
        break;
      case "csp-violation":
        // The sandbox proxy's own bundle evals (zod JIT) and trips the strict
        // profile CSP — harness infrastructure, not the app under test.
        if (
          entry.data &&
          !entry.probe &&
          !(String(entry.data.sourceFile ?? "").endsWith("/sandbox.js") &&
            entry.data.blockedURI === "eval")
        ) {
          state.cspViolations.push(entry.data);
        }
        break;
      case "tool-result-delivered":
        if (!isRemount) state.firstToolResultDeliveredAt = entry.ts;
        break;
      case "second-call-sent":
        if (state.secondCall) state.secondCall.sentAt ??= entry.ts;
        break;
      case "second-tool-result":
        if (state.secondCall) state.secondCall.deliveredAt = entry.ts;
        break;
      case "second-tool-result-withheld":
        if (state.secondCall) state.secondCall.withheld = true;
        break;
      case "cross-instance-leak":
        if (state.instance2) {
          if ((entry.data as { receivedOn?: number } | undefined)?.receivedOn === 2) state.instance2.leaksOn2++;
          else state.instance2.leaksOn1++;
        }
        break;
      case "instance2-skipped":
        if (state.instance2 && !state.instance2.skipped) {
          state.instance2.skipped = entry.payload ?? "instance #2 skipped";
        }
        break;
    }
    if (entry.marker) pushChecks(false);
  });

  // The JSON-RPC id of each instance's simulated model call, for
  // hostContext.toolInfo.id once it exists.
  const toolCallIds: Record<number, string | number | undefined> = {};

  // page -> node: MCP proxy (manual AppBridge handlers call this)
  await page.exposeBinding("__mcpProxy", async (source, op: string, params: unknown) => {
    if (source.frame !== page.mainFrame()) {
      throw new Error("proxy calls allowed from host page only");
    }
    const p = (params ?? {}) as Record<string, unknown>;
    switch (op) {
      case "tools/call":
      case "tools/call:harness": {
        const fromApp = op === "tools/call";
        const name = String(p.name ?? "");
        const label = fromApp
          ? "tools/call (app-initiated) -> server"
          : "tools/call (harness LLM sim) -> server";
        note(label, truncatePayload(p), "server");
        if (fromApp && conn.aggregator && state.aggregator) {
          const advertisedFor = conn.aggregator.advertise(name);
          state.aggregator.appCalls.push({
            name,
            bare: !conn.aggregator.isAdvertised(name),
            ...(conn.aggregator.isAdvertised(advertisedFor) ? { advertisedFor } : {}),
          });
        }
        try {
          const call = await callToolWithId(
            conn.mcp,
            p as { name: string; arguments?: Record<string, unknown> },
          );
          const result = call.result as { isError?: boolean };
          const isError = result.isError === true;
          if (fromApp) state.appToolCalls.push({ name, isError, at: Date.now() });
          else {
            state.harnessToolCall = { name, isError };
            toolCallIds[1] = call.id;
          }
          note(`server result (${isError ? "isError" : "ok"})`, truncatePayload(result), "server");
          pushChecks(false);
          return result;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (fromApp) state.appToolCalls.push({ name, isError: true, at: Date.now() });
          else state.harnessToolCall = { name, isError: true };
          if (isUnknownNamespaceError(e)) {
            // The gateway refuses the name before any upstream sees it, and the
            // app must get the JSON-RPC error frame from ext-apps#745 rather
            // than an isError result — the page turns this into that frame.
            note(`aggregator refused tools/call (${UNKNOWN_NAMESPACE_CODE})`, msg, "server");
            pushChecks(false);
            return { __mcpAppDebugRpcError: { code: e.code, message: msg } };
          }
          note("server tools/call threw", msg, "error");
          pushChecks(false);
          return { content: [{ type: "text", text: `tools/call failed: ${msg}` }], isError: true };
        }
      }
      case "tools/call:redelivery": {
        // check 8 — second call with varied arguments (profile mode)
        const sc = state.secondCall;
        if (sc) sc.sentAt ??= Date.now() - nodeEpoch;
        note("tools/call (redelivery probe) -> server", truncatePayload(p), "server");
        try {
          const result = (await conn.mcp.callTool(
            p as { name: string; arguments?: Record<string, unknown> },
          )) as { isError?: boolean };
          if (sc) {
            sc.resultAt = Date.now() - nodeEpoch;
            sc.resultIsError = result.isError === true;
          }
          note(`server result #2 (${result.isError === true ? "isError" : "ok"})`, truncatePayload(result), "server");
          pushChecks(false);
          return result;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (sc) {
            sc.resultAt = Date.now() - nodeEpoch;
            sc.resultIsError = true;
            sc.resultErrorMsg = msg;
          }
          note("server tools/call #2 threw", msg, "error");
          pushChecks(false);
          throw new Error(msg);
        }
      }
      case "tools/call:instance2": {
        // check 9 — instance #2's own LLM-sim call (not counted anywhere)
        note("tools/call (instance #2 harness) -> server", truncatePayload(p), "server");
        const call = await callToolWithId(
          conn.mcp,
          p as { name: string; arguments?: Record<string, unknown> },
        );
        toolCallIds[2] = call.id;
        return call.result;
      }
      case "tools/list": {
        // ext-apps#745 names tools/list as the app's other legitimate route to
        // the name the host knows, so it must show the rewritten names too.
        if (state.aggregator) state.aggregator.listedViaBridge = true;
        note("tools/list (app-initiated) -> server", truncatePayload(p), "server");
        return await conn.mcp.listTools();
      }
      case "harness/tool-call-id":
        return toolCallIds[Number(p.instance ?? 1)] ?? null;
      case "resources/list":
        return await conn.mcp.listResources(p);
      case "resources/read":
        return await conn.mcp.readResource(p as { uri: string });
      case "resources/templates/list":
        return await conn.mcp.listResourceTemplates(p);
      case "prompts/list":
        return await conn.mcp.listPrompts(p);
      default:
        throw new Error(`unknown proxy op: ${op}`);
    }
  });

  // Browser-side failures — often the ONLY evidence for silent render bugs.
  page.on("console", (msg) => {
    const type = msg.type();
    if (type === "error" || type === "warning") {
      const entry: LogEntry = {
        ts: Date.now() - nodeEpoch, dir: type === "error" ? "error" : "event", kind: "console",
        method: `console.${type}`, payload: truncatePayload(msg.text()),
      };
      emit(entry);
      pushToPanel(entry);
    }
  });
  page.on("pageerror", (err) => {
    const entry: LogEntry = {
      ts: Date.now() - nodeEpoch, dir: "error", kind: "jserror", method: "pageerror",
      payload: truncatePayload(err.message),
    };
    emit(entry);
    pushToPanel(entry);
  });
  page.on("requestfailed", (req) => {
    if (req.url().includes("favicon")) return;
    const entry: LogEntry = {
      ts: Date.now() - nodeEpoch, dir: "error", kind: "network", method: "request-failed",
      payload: truncatePayload(`${req.url()} — ${req.failure()?.errorText}`),
    };
    emit(entry);
    pushToPanel(entry);
  });

  nodeEpoch = Date.now();
  await page.goto(`${host.origin}/`);

  /* ---- 6. observation window, then verdict.
     Ends early when all checks have passed and stayed passed for a 2 s quiet
     period (late CSP violations can still flip a check), when the user closes
     the window, or at the full window — whichever comes first. */
  const EARLY_EXIT_QUIET_MS = 2000;
  // Profile mode adds checks 8-10 to the exit condition: everything must be
  // RESOLVED (a terminal fail like a withheld redelivery counts), and 1-7
  // must all pass — otherwise wait the full window like scan mode does.
  const profileResolved = (): boolean => {
    if (!opts.profile) return true;
    const sc = state.secondCall;
    const scDone = !!sc && (
      sc.skipped !== undefined || sc.withheld === true ||
      sc.deliveredAt !== undefined || sc.resultIsError === true
    );
    const i2 = state.instance2;
    const i2Done = !!i2 && (i2.skipped !== undefined || i2.uiInitializeRespondedAt !== undefined);
    return scDone && i2Done && state.navProbe !== undefined && state.cspProbe?.pending !== true;
  };
  await new Promise<void>((resolve) => {
    let allPassSince: number | undefined;
    const poll = setInterval(() => {
      if (pageClosed) return finish();
      if (opts.fullWindow) return;
      if (
        evaluateChecks(state, opts.profile).every((c) => c.pass) &&
        (evaluateAggregatorCheck(state)?.pass ?? true) &&
        (evaluateCspProbeCheck(state)?.pass ?? true) &&
        (!opts.remount || state.remount?.completed === true || state.remount?.error !== undefined) &&
        profileResolved()
      ) {
        allPassSince ??= Date.now();
        if (Date.now() - allPassSince >= EARLY_EXIT_QUIET_MS) {
          note("all checks passed — ending observation early (--full-window to wait the full window)");
          finish();
        }
      } else {
        allPassSince = undefined;
      }
    }, 250);
    const timer = setTimeout(() => finish(), opts.timeoutSec * 1000);
    const finish = () => {
      clearInterval(poll);
      clearTimeout(timer);
      if (remountTimer) clearTimeout(remountTimer);
      resolve();
    };
  });

  const report = buildReport(
    state,
    {
      server: serverLabel,
      tool: tool.name,
      mode: opts.mode + (opts.modeNote ? ` (${opts.modeNote})` : ""),
    },
    opts.profile ? { profile: opts.profile, windowSec: opts.timeoutSec } : undefined,
  );
  pushChecks(true);

  if (opts.screenshot && !pageClosed) {
    await new Promise((r) => setTimeout(r, 300));
    await page.screenshot({ path: opts.screenshot }).catch((e) => {
      process.stderr.write(`screenshot failed: ${e}\n`);
    });
    process.stderr.write(`screenshot saved: ${opts.screenshot}\n`);
  }

  // Profile mode prints its own per-profile blocks + verdict (profile-run.ts).
  if (!opts.profile) printHumanReport(report, opts.json);

  if (!opts.json && !opts.headless && !pageClosed && !opts.profile) {
    process.stderr.write(
      `\n${color(36, "Browser window stays open for interactive debugging — close it (or Ctrl+C) to exit.")}\n`,
    );
    await Promise.race([
      page.waitForEvent("close", { timeout: 0 }).catch(() => {}),
      new Promise<void>((resolve) => process.once("SIGINT", () => resolve())),
    ]);
  }

  // Video finalizes when the context closes; saveAs needs the browser alive.
  if (opts.video && videoContext) {
    const video = page.video();
    await videoContext.close().catch(() => {});
    if (video) {
      try {
        await video.saveAs(opts.video);
        process.stderr.write(`video saved: ${opts.video}\n`);
      } catch (e) {
        process.stderr.write(`video save failed: ${e}\n`);
      }
    }
  }
  if (browser) {
    await browser.close().catch(() => {});
  } else {
    await page.close().catch(() => {});
  }
  if (videoTmpDir) await rm(videoTmpDir, { recursive: true, force: true }).catch(() => {});

  if (recorder && opts.recordCassette) {
    try {
      await recorder.save(opts.recordCassette);
      const saved = recorder.toCassette();
      process.stderr.write(
        `cassette saved: ${opts.recordCassette} (${saved.entries.length} entries)\n`,
      );
    } catch (e) {
      process.stderr.write(`cassette write failed: ${e}\n`);
    }
  }

  if (opts.logFile) {
    try {
      const lines = [...allEntries.map((e) => JSON.stringify(e)), JSON.stringify(report)];
      await writeFile(opts.logFile, lines.join("\n") + "\n", "utf-8");
      process.stderr.write(`protocol log saved: ${opts.logFile} (${allEntries.length} entries)\n`);
    } catch (e) {
      process.stderr.write(`log file write failed: ${e}\n`);
    }
  }

  sandbox.server.close();
  host.server.close();
  await conn.mcp.close().catch(() => {});

  return { kind: "report", report, entries: allEntries };
}

/**
 * A second tools/call needs DIFFERENT arguments to exercise redelivery
 * (check 8). Varies the first string/number/boolean property found in the
 * tool's inputSchema; returns null when there is nothing to vary — the check
 * then SKIPs as "tool is not argument-sensitive".
 */
export function deriveSecondArgs(
  tool: { inputSchema?: { properties?: Record<string, unknown> } },
  firstArgs: Record<string, unknown>,
): { args: Record<string, unknown>; label: string } | null {
  const props = tool.inputSchema?.properties ?? {};
  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== "object") continue;
    const prop = rawProp as { type?: unknown; enum?: unknown[]; default?: unknown };
    const current = firstArgs[key] ?? prop.default;
    let second: unknown;
    if (Array.isArray(prop.enum) && prop.enum.length >= 2) {
      second = prop.enum.find((v) => v !== current) ?? prop.enum[1];
    } else if (prop.type === "string" || typeof current === "string") {
      second = `${typeof current === "string" && current !== "" ? current : "probe"}-2`;
    } else if (prop.type === "number" || prop.type === "integer" || typeof current === "number") {
      second = (typeof current === "number" ? current : 0) + 1;
    } else if (prop.type === "boolean" || typeof current === "boolean") {
      second = !(current === true);
    } else {
      continue;
    }
    return { args: { ...firstArgs, [key]: second }, label: `${key}: ${JSON.stringify(second)}` };
  }
  return null;
}

/** The app lives in the inner iframe of the sandbox frame, which the outer
 * proxy document.writes so it inherits the sandbox origin and header CSP. */
function appFrameOf(page: Page, sandboxOrigin: string): Frame | undefined {
  const sandboxFrame = page.frames().find((f) => f.url().startsWith(sandboxOrigin));
  return sandboxFrame?.childFrames()[0];
}

/** The same URL can appear in both declared lists, so the route's hit set is
 * keyed by which half of the probe made the request. */
function probeKey(kind: CspProbeTarget["kind"], url: string): string {
  return `${kind} ${url}`;
}

const PROBE_TIMEOUT_MS = 2000;

/**
 * Check 12: ask the sandbox itself whether the origins the server declared in
 * `_meta.ui.csp` are actually reachable from inside it — an <img> per
 * resourceDomains entry, a fetch() per connectDomains entry. A request the
 * route handler answers got past the policy; a securitypolicyviolation naming
 * the origin means the policy stopped it before any request was made.
 */
async function runCspProbe(
  page: Page,
  sandboxOrigin: string,
  targets: CspProbeTarget[],
  answered: Set<string>,
  probe: NonNullable<HarnessState["cspProbe"]>,
  note: (method: string, payload?: string, dir?: LogEntry["dir"]) => void,
): Promise<void> {
  const appFrame = appFrameOf(page, sandboxOrigin);
  if (!appFrame) {
    probe.skipped = "CSP origin probe skipped: app frame not found";
    note("resource-csp probe", probe.skipped);
    return;
  }
  const violations = await appFrame.evaluate(
    async (arg: { targets: CspProbeTarget[]; timeoutMs: number }) => {
      const seen: Array<{ directive: string; blockedURI: string }> = [];
      const onViolation = (e: SecurityPolicyViolationEvent) => {
        seen.push({
          directive: e.effectiveDirective || e.violatedDirective,
          blockedURI: e.blockedURI,
        });
      };
      document.addEventListener("securitypolicyviolation", onViolation);
      const settle = (run: () => Promise<unknown>) =>
        Promise.race([
          run().then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((r) => setTimeout(r, arg.timeoutMs)),
        ]);
      await Promise.all(
        arg.targets.map((t) =>
          settle(() =>
            t.kind === "connect"
              ? fetch(t.url, { mode: "cors" })
              : new Promise((resolve, reject) => {
                  const img = new Image();
                  img.onload = resolve;
                  img.onerror = reject;
                  img.src = t.url;
                }),
          ),
        ),
      );
      // The violation event can land a tick after the load error it caused.
      await new Promise((r) => setTimeout(r, 100));
      document.removeEventListener("securitypolicyviolation", onViolation);
      return seen;
    },
    { targets, timeoutMs: PROBE_TIMEOUT_MS },
  );

  probe.results = targets.map((t) => {
    // Chromium reports the full probe URL; CSP permits a report truncated to
    // the origin, and two entries can share an origin under different paths.
    const hits = violations.filter((v) => v.blockedURI === t.url || v.blockedURI === t.origin);
    const wanted = t.kind === "resource" ? "img-src" : "connect-src";
    const violation = hits.find((v) => v.directive === wanted) ?? hits[0];
    const outcome = answered.has(probeKey(t.kind, t.url))
      ? ("allowed" as const)
      : violation
        ? ("blocked" as const)
        : ("unknown" as const);
    return { ...t, outcome, ...(violation ? { directive: violation.directive } : {}) };
  });

  const allowed = probe.results.filter((r) => r.outcome === "allowed").length;
  const escaped = probe.requestsSeen - probe.requestsFulfilled - probe.requestsBlocked;
  note(
    "resource-csp probe",
    `${allowed}/${probe.results.length} reachable; ` +
      `${probe.requestsSeen} probe request(s) attempted, ` +
      `${probe.requestsFulfilled} answered locally, ` +
      `${probe.requestsBlocked} stopped by CSP, ${escaped} escaped`,
  );
}

/**
 * Check 10: attempt window.open and a target=_blank click from inside the
 * app frame, and record who blocked it. Playwright emits a context "page"
 * event when the popup actually opens; a console message naming the
 * sandboxed frame distinguishes a sandbox block from a browser-level one.
 */
async function runNavProbe(
  page: Page,
  sandboxOrigin: string,
  state: HarnessState,
  note: (method: string, payload?: string, dir?: LogEntry["dir"]) => void,
  popupsAllowed: boolean,
): Promise<void> {
  const appFrame = appFrameOf(page, sandboxOrigin);
  if (!appFrame) {
    state.navProbe = { popupsAllowed, error: "navigation probe skipped: app frame not found" };
    note("external-navigation probe", state.navProbe.error);
    return;
  }
  let sandboxConsoleSeen = false;
  const consoleListener = (msg: { text(): string }) => {
    if (/sandbox/i.test(msg.text()) && /(popup|window|opening|navigat)/i.test(msg.text())) {
      sandboxConsoleSeen = true;
    }
  };
  page.on("console", consoleListener);
  const context = page.context();

  const attempt = async (run: () => Promise<void>): Promise<"opened" | "blocked"> => {
    const popupPromise = context.waitForEvent("page", { timeout: 2000 }).catch(() => null);
    await run();
    const popup = await popupPromise;
    if (popup) {
      await popup.close().catch(() => {});
      return "opened";
    }
    return "blocked";
  };

  try {
    // Both attempts run from a REAL Playwright click. Calling window.open
    // straight out of evaluate() has no user activation, so Chromium's popup
    // blocker rejects it before the sandbox policy is ever consulted — which
    // would make every profile look like it blocks popups.
    const windowOpen = await attempt(async () => {
      await appFrame.evaluate(() => {
        const b = document.createElement("button");
        b.id = "__mcpNavProbeOpen";
        b.textContent = "nav probe";
        // In-viewport (Playwright cannot click off-screen) but visually inert.
        b.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.01;z-index:2147483647";
        b.onclick = () => {
          window.open("https://example.com/", "_blank");
        };
        document.body.appendChild(b);
      });
      await appFrame.locator("#__mcpNavProbeOpen").click({ timeout: 3000, force: true });
    });
    const anchor = await attempt(async () => {
      await appFrame.evaluate(() => {
        const a = document.createElement("a");
        a.id = "__mcpNavProbeAnchor";
        a.href = "https://example.com/";
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "nav probe anchor";
        a.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.01;z-index:2147483647";
        document.body.appendChild(a);
      });
      await appFrame.locator("#__mcpNavProbeAnchor").click({ timeout: 3000, force: true });
    });
    await appFrame
      .evaluate(() => {
        document.getElementById("__mcpNavProbeOpen")?.remove();
        document.getElementById("__mcpNavProbeAnchor")?.remove();
      })
      .catch(() => {});
    // Console events arrive asynchronously — give them a beat.
    await new Promise((r) => setTimeout(r, 300));
    state.navProbe = { popupsAllowed, windowOpen, anchor, sandboxConsoleSeen };
    note(
      "external-navigation probe",
      `window.open ${windowOpen}, target=_blank ${anchor}` +
        (sandboxConsoleSeen ? " (sandbox named as blocker in console)" : ""),
    );
  } catch (e) {
    state.navProbe = {
      popupsAllowed,
      error: `navigation probe failed: ${e instanceof Error ? e.message : e}`,
    };
    note("external-navigation probe", state.navProbe.error);
  } finally {
    page.off("console", consoleListener);
  }
}

async function autoInteract(
  page: Page,
  sandboxOrigin: string,
  clickText: string | undefined,
  state: HarnessState,
  note: (method: string, payload?: string, dir?: LogEntry["dir"]) => void,
): Promise<void> {
  const appFrame = appFrameOf(page, sandboxOrigin);
  if (!appFrame) {
    state.interactNote = "auto-interact: app frame not found";
    note("auto-interact", state.interactNote);
    return;
  }
  // :not(...) keeps check 10's injected probe controls out of the selection —
  // they can be present when the two timers overlap.
  const target = clickText
    ? appFrame.getByRole("button", { name: clickText }).or(appFrame.getByText(clickText)).first()
    : appFrame.locator("button:not(#__mcpNavProbeOpen):not(#__mcpNavProbeAnchor)").first();
  try {
    await target.click({ timeout: 4000 });
    const label = clickText ?? (await target.textContent().catch(() => null)) ?? "(first button)";
    note("auto-interact", `clicked ${JSON.stringify(label.trim())} in the app to provoke app-initiated activity`);
  } catch {
    state.interactNote = clickText
      ? `auto-interact could not click "${clickText}"`
      : "auto-interact found no clickable button in the app";
    note("auto-interact", state.interactNote);
  }
}

function printHumanReport(report: CheckReport, jsonMode: boolean): void {
  if (jsonMode) {
    process.stdout.write(JSON.stringify(report) + "\n");
    return;
  }
  const mark = (p: boolean) => (p ? color(32, "PASS") : color(31, "FAIL"));
  process.stderr.write("\n");
  process.stdout.write(
    `Results — server ${report.server}, tool ${report.tool}, mode ${report.mode}\n`,
  );
  for (const c of report.checks) {
    process.stdout.write(`  ${mark(c.pass)}  ${c.title.padEnd(30)} ${c.detail}\n`);
  }
  process.stdout.write(
    `  ${report.passed}/${report.checks.length} checks passed` +
      (report.failed ? ` — ${color(31, `${report.failed} FAILED`)}` : ` ${color(32, "OK")}`) +
      "\n",
  );
}
