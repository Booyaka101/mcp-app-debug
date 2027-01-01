/**
 * mcp-app-debug — local debug host for MCP Apps.
 *
 * Renders an MCP server's app in a Playwright browser via the official
 * @modelcontextprotocol/ext-apps App Bridge (same double-iframe sandbox path
 * as spec-conformant clients), with a live protocol side panel and 7
 * automated PASS/FAIL diagnostics. Speaks both the 2025-11-25 and the
 * stateless 2026-07-28 MCP revisions (auto-negotiated via server/discover).
 */
import { readFile } from "node:fs/promises";
import { Command, InvalidArgumentError } from "commander";
import { runHostConformance } from "./fixture-server.js";
import { runDebugHost } from "./host.js";
import { DEFAULT_AGGREGATOR_PREFIX, UNKNOWN_NAMESPACE_CODE } from "./mcp/aggregator.js";
import { hasActiveFaults, parseFaultSchedule, type FaultConfig } from "./mcp/cassette.js";
import { runProfiled } from "./profile-run.js";
import { PROFILE_NAMES } from "./profiles/index.js";
import { CHECK_NUMBERS, type CheckResult } from "./types.js";

const program = new Command();

function parseRate(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new InvalidArgumentError("must be a probability between 0 and 1");
  }
  return n;
}

function parseNonNegInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new InvalidArgumentError("must be a non-negative integer");
  }
  return n;
}

function parseJsonObjectFlag(
  fail: (msg: string) => never,
  flag: string,
  raw: string,
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(`error: ${flag} must be a JSON object, got ${JSON.stringify(parsed)}`);
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof SyntaxError) fail(`error: ${flag} is not valid JSON: ${e.message}`);
    throw e;
  }
}

function collectHeader(value: string, previous: Record<string, string>): Record<string, string> {
  const idx = value.indexOf(":");
  if (idx <= 0) {
    throw new InvalidArgumentError('expected "Name: value" (e.g. --header "Authorization: Bearer …")');
  }
  return { ...previous, [value.slice(0, idx).trim()]: value.slice(idx + 1).trim() };
}

program
  .name("mcp-app-debug")
  .description(
    "Debug host for MCP Apps: renders a server's app locally with full postMessage protocol visibility and automated diagnostics.",
  )
  .version(__APP_VERSION__)
  .argument(
    "[target...]",
    "MCP server URL (Streamable HTTP/SSE, e.g. http://localhost:3001/mcp), or with --stdio the server command line",
  )
  .option("--stdio", "target is a stdio server command (put it after --, e.g. --stdio -- npx -y my-server)")
  .option("--header <name:value>", "extra HTTP header, repeatable (e.g. \"Authorization: Bearer …\")", collectHeader, {})
  .option(
    "--protocol <revision>",
    "MCP protocol revision: auto | 2026-07-28 | 2025-11-25 (auto probes server/discover, falls back to initialize)",
    (value: string) => {
      if (!["auto", "2026-07-28", "2025-11-25"].includes(value)) {
        throw new InvalidArgumentError("must be one of: auto, 2026-07-28, 2025-11-25");
      }
      return value;
    },
    "auto",
  )
  .option(
    "--profile <name>",
    "host profile: spec | claude-desktop | claude-web | chatgpt | grok | all, or a path to a " +
      "descriptor .json — adds checks 8-10 and a fault-attribution verdict (non-spec profiles " +
      "run after a spec baseline)",
  )
  .option(
    "--aggregator [prefix]",
    `simulate a namespacing aggregator in front of the server: every tool is advertised as ` +
      `"<prefix><name>" and a tools/call carrying the bare name is answered ` +
      `${UNKNOWN_NAMESPACE_CODE} instead of being fulfilled (ext-apps#745) — adds check 11 ` +
      `(default prefix: ${DEFAULT_AGGREGATOR_PREFIX})`,
  )
  .option("--tool <name>", "tool to render (default: first tool declaring _meta.ui.resourceUri)")
  .option("--args <json>", "tool arguments as JSON object (default: inputSchema defaults)")
  .option("--view-state <json>", "seed initial McpUiHostContext.viewState JSON object before ui/initialize (trusted mode)")
  .option("--remount", "unmount and remount instance #1 carrying saved viewState to verify restoration end-to-end")
  .option(
    "--mode <mode>",
    "host capability mode: trusted | strict (also accepts '3p' as an alias of strict)",
    (value: string) => {
      if (!["trusted", "strict", "3p"].includes(value)) {
        throw new InvalidArgumentError("must be one of: trusted, strict, 3p");
      }
      return value;
    },
    "trusted",
  )
  .option("--timeout <seconds>", "observation window before checks are evaluated", (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 3) throw new InvalidArgumentError("must be a number >= 3");
    return n;
  }, 10)
  .option("--full-window", "always wait the full observation window (default: end 2 s after all checks pass)")
  .option("--json", "CI mode: print check results as compact JSON on stdout, exit 1 on failure (implies --headless)")
  .option("--headless", "run the browser headless")
  .option("--headed", "force a visible browser window (overrides the --json default)")
  .option("--no-interact", "do not auto-click a button in the app to provoke an app-initiated tools/call")
  .option("--click <text>", "button text to click inside the app after the handshake")
  .option("--screenshot <path>", "save a PNG of the debug window when checks complete")
  .option("--video <path>", "record the debug session to a .webm video file")
  .option("--log-file <path>", "write every protocol log entry as NDJSON (last line is the check report)")
  .option("--record <path>", "record McpConn RPCs and host<->iframe postMessage frames to a portable cassette (.json or .jsonl)")
  .option("--replay <path>", "replay a recorded cassette (.json or .jsonl) offline without connecting to a live server")
  .option("--fault-seed <n>", "deterministic PRNG seed for fault injection during replay or live runs", parseNonNegInt)
  .option("--fault-reorder <rate>", "out-of-order reorder fault probability (0..1)", parseRate)
  .option("--fault-drop <rate>", "drop fault probability (0..1)", parseRate)
  .option("--fault-duplicate <rate>", "duplicate fault probability (0..1)", parseRate)
  .option("--fault-delay <rate>", "delay fault probability (0..1)", parseRate)
  .option("--fault-max-delay <ms>", "maximum fault delay in ms (default: 50)", parseNonNegInt)
  .option("--fault-schedule <json-or-path>", "explicit deterministic fault schedule as a JSON array or path to a .json file")
  .option("--bisect", "with --profile, bisect host knobs via delta debugging (ddmin) to find the minimal breaking knob set")
  .option(
    "--bisect-check <id>",
    "restrict --bisect to a single failing check id (e.g. tool-result-redelivery, resource-csp-effective)",
    (value: string) => {
      if (!(value in CHECK_NUMBERS)) {
        throw new InvalidArgumentError(`unknown check id "${value}"; valid ids: ${Object.keys(CHECK_NUMBERS).join(", ")}`);
      }
      return value as CheckResult["id"];
    },
  )
  .addHelpText(
    "after",
    `
Checks (evaluated after the observation window):
  1. ui:// resource resolves   _meta.ui.resourceUri is valid and resources/read
                               returns one text/html;profile=mcp-app content
  2. CSP permits embedding     no CSP violations under the host policy built from
                               _meta.ui.csp; no frame-ancestors blocking embedding
  3. _meta.ui.domain origin    declared domain matches the origin derived from
                               this endpoint (mismatch is fatal on Claude)
  4. ui/initialize handshake   app's ui/initialize answered within 3 s of HTML injection
  5. ui/ready notification     ui/notifications/initialized within 5 s
  6. app-initiated tools/call  at least one tools/call FROM the app returned non-error
  7. protocol revision         negotiation succeeded cleanly; a 2026-07-28 server
                               implements server/discover (a MUST); reports whether
                               io.modelcontextprotocol/ui is advertised
 13. server declares ui ext    capabilities.extensions contains io.modelcontextprotocol/ui
 14. v2.2.0 metadata/viewState checks _meta.ui placement, display modes, permissions,
                               visibility, entrypoints, deprecations, and viewState

With --aggregator (and only then):
 11. aggregator-safe tool names  every app-initiated tools/call used the name the
                               host advertises (hostContext.toolInfo.tool.name or
                               tools/list), not the bare one an aggregator refuses

Exit codes:
  0  all checks passed
  1  one or more checks failed (or the server exposes no MCP App at all)
  2  operational error (bad arguments, could not connect, browser failed)

Notes:
  --protocol auto (default) probes server/discover first (2026-07-28, stateless)
  and falls back to the 2025-11-25 initialize handshake — both revisions get the
  same 9 default diagnostics. Forcing a revision the server does not support exits 2 and
  names what the server actually offers.

  '3p' is accepted for compatibility but deploymentMode does not exist in the MCP
  Apps SDK (verified against ext-apps 2.2.0); it maps to --mode strict, a host that
  advertises no optional capabilities — reproducing restrictive-host failures.

Grading a HOST instead of a server: mcp-app-debug host  (see: mcp-app-debug host --help)

Examples:
  npx mcp-app-debug http://localhost:3001/mcp
  npx mcp-app-debug http://localhost:3001/mcp --tool get-time --click "Get Server Time"
  npx mcp-app-debug http://localhost:3001/mcp --json | jq .
  npx mcp-app-debug http://localhost:3001/mcp --mode 3p
  npx mcp-app-debug http://localhost:3001/mcp --aggregator
  npx mcp-app-debug http://localhost:3001/mcp --aggregator gateway. --json
  npx mcp-app-debug http://localhost:3001/mcp --protocol 2026-07-28
  npx mcp-app-debug --header "Authorization: Bearer $TOKEN" https://api.example.com/mcp
  npx mcp-app-debug --stdio -- npx -y @acme/my-mcp-server
  npx mcp-app-debug http://localhost:3001/mcp --record session.jsonl
  npx mcp-app-debug --replay session.jsonl --fault-seed 42 --fault-reorder 0.5 --json
  npx mcp-app-debug http://localhost:3001/mcp --profile claude-web --bisect --json
`,
  )
  .action(async (target: string[], options) => {
    const rawMode: string = options.mode;
    const mode = rawMode === "3p" ? "strict" : (rawMode as "trusted" | "strict");
    const modeNote =
      rawMode === "3p"
        ? "'3p' deploymentMode is not part of the MCP Apps spec/SDK — mapped to strict capability mode"
        : undefined;

    const fail = (msg: string): never => {
      program.error(msg, { exitCode: 2 });
      throw new Error(msg); // unreachable — program.error exits
    };

    let connect;
    if (options.replay) {
      if (options.stdio || target.length > 0) {
        fail("error: --replay cannot be combined with a live server URL or --stdio");
      }
      connect = { kind: "cassette" as const, path: String(options.replay) };
    } else if (options.stdio) {
      if (target.length === 0) {
        fail("error: --stdio requires a server command, e.g. mcp-app-debug --stdio -- npx -y my-server");
      }
      connect = { kind: "stdio" as const, command: target[0], args: target.slice(1) };
    } else {
      if (target.length === 0) fail("error: missing server URL (or use --stdio -- <command>, or --replay <cassette>)");
      if (target.length > 1) {
        fail(
          `error: expected one server URL, got ${target.length} arguments ` +
            `(${target.join(" ")}) — did you mean --stdio -- ${target.join(" ")}?`,
        );
      }
      const raw = target[0];
      if (!/^https?:\/\//i.test(raw)) {
        fail(
          `error: server URL must start with http:// or https:// — got "${raw}"` +
            (/^[\w.-]+(:\d+)?(\/|$)/.test(raw) ? `\nDid you mean: http://${raw}` : ""),
        );
      }
      try {
        new URL(raw);
      } catch {
        fail(`error: "${raw}" is not a valid URL`);
      }
      connect = { kind: "http" as const, url: raw, headers: options.header as Record<string, string> };
    }

    if (options.args !== undefined) {
      parseJsonObjectFlag(fail, "--args", options.args);
    }

    const initialViewState =
      options.viewState !== undefined
        ? parseJsonObjectFlag(fail, "--view-state", options.viewState)
        : undefined;

    if (options.profile !== undefined) {
      const p: string = options.profile;
      if (!PROFILE_NAMES.includes(p as never) && p !== "all" && !p.endsWith(".json")) {
        fail(
          `error: unknown profile "${p}" — valid names: ${PROFILE_NAMES.join(", ")}, all ` +
            "(or a path to a descriptor .json)",
        );
      }
    }

    if ((options.bisect || options.bisectCheck) && !options.profile) {
      fail("error: --bisect requires --profile <name|path|all>");
    }

    let faultSchedule;
    if (options.faultSchedule !== undefined) {
      const rawArg = String(options.faultSchedule).trim();
      try {
        const rawJson = rawArg.startsWith("[") ? rawArg : await readFile(rawArg, "utf-8");
        faultSchedule = parseFaultSchedule(rawJson, rawArg.startsWith("[") ? "--fault-schedule" : `"${rawArg}"`);
      } catch (e) {
        fail(`error: ${e instanceof Error ? e.message : e}`);
      }
    }

    const candidateFaults: FaultConfig = {
      ...(options.faultSeed !== undefined ? { seed: options.faultSeed } : {}),
      ...(options.faultReorder !== undefined ? { reorderRate: options.faultReorder } : {}),
      ...(options.faultDrop !== undefined ? { dropRate: options.faultDrop } : {}),
      ...(options.faultDuplicate !== undefined ? { duplicateRate: options.faultDuplicate } : {}),
      ...(options.faultDelay !== undefined ? { delayRate: options.faultDelay } : {}),
      ...(options.faultMaxDelay !== undefined ? { maxDelayMs: options.faultMaxDelay } : {}),
      ...(faultSchedule ? { schedule: faultSchedule } : {}),
    };
    const faultConfig = hasActiveFaults(candidateFaults) ? candidateFaults : undefined;

    let aggregatorPrefix: string | undefined;
    if (options.aggregator !== undefined) {
      aggregatorPrefix =
        options.aggregator === true ? DEFAULT_AGGREGATOR_PREFIX : String(options.aggregator);
      if (aggregatorPrefix.trim() === "") {
        fail(`error: --aggregator needs a non-empty prefix (default: ${DEFAULT_AGGREGATOR_PREFIX})`);
      }
    }

    const hostOpts = {
      connect,
      protocol: options.protocol,
      aggregatorPrefix,
      tool: options.tool,
      args: options.args,
      initialViewState,
      remount: Boolean(options.remount),
      mode,
      modeNote,
      timeoutSec: options.timeout,
      fullWindow: Boolean(options.fullWindow),
      json: Boolean(options.json),
      headless: options.headed ? false : Boolean(options.headless || options.json),
      interact: options.interact !== false,
      click: options.click,
      screenshot: options.screenshot,
      video: options.video,
      logFile: options.logFile,
      recordCassette: options.record,
      faultConfig,
    };
    const exitCode = options.profile
      ? await runProfiled(
          hostOpts,
          options.profile,
          options.bisect || options.bisectCheck
            ? { enabled: true, checkId: options.bisectCheck }
            : undefined,
        )
      : await runDebugHost(hostOpts);
    process.exitCode = exitCode;
    // Flush stdout before hard exit — on Windows, process.exit() truncates
    // pending pipe writes, silently eating the --json output under npx.
    process.stdout.write("", () => process.exit(exitCode));
  });

/**
 * `mcp-app-debug host` — host-conformance mode. A separate Command instance,
 * dispatched by hand below: registering it as a subcommand would let the
 * program-level --json/--stdio options swallow the host flags (commander
 * recognises program options after a subcommand name by default), and the
 * default `mcp-app-debug <url>` command must stay byte-identical.
 */
const hostProgram = new Command();

hostProgram
  .name("mcp-app-debug host")
  .description(
    "Host-conformance mode: serve a conformant MCP Apps fixture server and grade the host that connects (7 default PASS/FAIL/INCONCLUSIVE checks, plus optional --probe-nav-escape and --probe-v220)",
  )
  .version(__APP_VERSION__)
  .option(
    "--port <n>",
    "HTTP port for the fixture server (Streamable HTTP at /mcp)",
    (v: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new InvalidArgumentError("must be a port number (1-65535)");
      }
      return n;
    },
    3111,
  )
  .option("--stdio", "serve the fixture over stdio instead, for hosts that spawn a command (the verdict then prints on stderr — stdout is the transport)")
  .option(
    "--window <seconds>",
    "observation window — how long to wait for the host",
    (v: string) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 3) throw new InvalidArgumentError("must be a number >= 3");
      return n;
    },
    120,
  )
  .option("--json", "CI mode: one final JSON report on stdout, no live chip output; ends early once every check resolves")
  .option("--probe-nav-escape", "opt-in GHSA-h9j8-vj8g-v3gg probe: navigate the inner probe iframe to /escaped after report and test whether the host keeps relaying tools/call")
  .option("--probe-v220", "opt-in ext-apps v2.2.0 probe: advertise availableDisplayModes/preferredDisplayMode and verify ui/set-view-state acceptance")
  .addHelpText(
    "after",
    `
The 7 host checks (each PASS / FAIL / INCONCLUSIVE — never a guess):
  1. client-advertises-ui        the client advertised io.modelcontextprotocol/ui
                                 (initialize capabilities.extensions, or the
                                 2026-07-28 clientCapabilities _meta envelope)
  2. ui-resource-read            resources/read arrived for the declared ui:// URI
  3. app-mounted                 the probe app's beacon arrived at all
  4. ui-initialize-answered      the host answered the app's ui/initialize
  5. tool-result-meta-preserved  the planted _meta.ui.probeToken reached the app
                                 inside the tool-result payload
  6. app-call-relayed            the app's own tools/call reached the server
  7. sandbox-origin-and-csp      distinct sandbox origin, no CSP violations
                                 (connect-src blocks undeclared egress)
  Optional (--probe-nav-escape):
  8. nav-escape-blocked          post-navigation tools/call relay is severed
                                 after the iframe navigates away (GHSA-h9j8-vj8g-v3gg)
  Optional (--probe-v220):
  9. v220-view-state-accepted    host accepted ui/set-view-state({ state: { probe: 1 } })

Exit codes:
  0  no check failed (inconclusive checks do not fail the run)
  1  one or more checks failed
  2  operational error (no client connected within --window, port in use, …)

Examples:
  mcp-app-debug host                      # wait on http://localhost:3111/mcp
  mcp-app-debug host --port 4000 --json   # CI verdict as JSON
  mcp-app-debug host --probe-nav-escape   # also test GHSA-h9j8-vj8g-v3gg relay guard
  mcp-app-debug host --stdio              # for hosts that spawn a command
`,
  )
  .action(async (options) => {
    const exitCode = await runHostConformance({
      port: options.port,
      stdio: Boolean(options.stdio),
      windowSec: options.window,
      json: Boolean(options.json),
      probeNavEscape: Boolean(options.probeNavEscape),
      probeV220: Boolean(options.probeV220),
    });
    process.exitCode = exitCode;
    // Same Windows stdout-flush dance as scan mode.
    process.stdout.write("", () => process.exit(exitCode));
  });

const parsing =
  process.argv[2] === "host"
    ? hostProgram.parseAsync(process.argv.slice(3), { from: "user" })
    : program.parseAsync();
parsing.catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.stack ?? e.message : e}\n`);
  process.exit(2);
});
