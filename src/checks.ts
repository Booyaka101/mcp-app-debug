/**
 * Default diagnostics (1-7, 13, 14), plus the profile-mode checks 8-10 and
 * standalone checks 11-12, evaluated over harness state.
 */
import { checkAppDomain } from "./domain.js";
import type { ProfileDescriptor } from "./profiles/index.js";
import type { CheckReport, CheckResult, CheckStatus, HarnessState } from "./types.js";

export const UI_INITIALIZE_DEADLINE_MS = 3000;
export const UI_READY_DEADLINE_MS = 5000;

const RESOURCE_ONLY_UI_KEYS = [
  "csp",
  "permissions",
  "domain",
  "prefersBorder",
  "availableDisplayModes",
  "preferredDisplayMode",
] as const;
const VALID_DISPLAY_MODES = new Set(["inline", "fullscreen", "pip"]);
const VALID_PERMISSION_KEYS = new Set(["camera", "microphone", "geolocation", "clipboardWrite"]);
const VALID_TOOL_VISIBILITY = new Set(["model", "app"]);
const REVERSE_DOMAIN_ENTRYPOINT_RE = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+\/[a-zA-Z0-9._-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidEntrypointType(type: string): boolean {
  return type === "global" || type === "thread" || REVERSE_DOMAIN_ENTRYPOINT_RE.test(type);
}

export function statusOf(check: CheckResult): CheckStatus {
  return check.status ?? (check.pass ? "pass" : "fail");
}

export function evaluateChecks(state: HarnessState, profile?: ProfileDescriptor): CheckResult[] {
  const checks: CheckResult[] = [];

  // (a) _meta.ui.resourceUri is a valid ui:// path that serves an MCP App resource
  {
    let pass = false;
    let detail: string;
    if (!state.resourceUri && !state.resourceError) {
      detail = "tool declares no _meta.ui.resourceUri";
    } else if (!state.resourceUriValid) {
      detail = state.resourceError ?? `invalid resource URI "${state.resourceUri}"`;
    } else if (!state.resourceOk) {
      detail = `${state.resourceUri}: ${state.resourceError ?? "fetch failed"}`;
    } else {
      pass = true;
      detail = `${state.resourceUri} (${state.resourceMime}, ${state.resourceBytes} bytes)`;
    }
    checks.push({ id: "resource-uri", title: "ui:// resource resolves", pass, detail });
  }

  // (b) CSP allows the app to render inside the host sandbox
  {
    let pass = false;
    let detail: string;
    if (!state.resourceOk) {
      detail = "skipped evaluation — no UI resource was fetched (see resource-uri)";
    } else if (state.metaCspIssue) {
      detail = state.metaCspIssue;
    } else if (state.sandboxNavigation) {
      detail =
        `inner sandbox iframe navigated away from its initial document (${state.sandboxNavigation.reason}` +
        `${state.sandboxNavigation.to ? ` → ${state.sandboxNavigation.to}` : ""}) — ` +
        "bridge relay severed (GHSA-h9j8-vj8g-v3gg)";
    } else if (state.cspViolations.length > 0) {
      const first = state.cspViolations[0];
      detail =
        `${state.cspViolations.length} CSP violation(s) under the host policy — ` +
        `first: ${first.violatedDirective} blocked ${first.blockedURI}` +
        (state.resourceCsp
          ? ""
          : " (resource declares no _meta.ui.csp; external origins must be listed there)");
    } else {
      pass = true;
      detail = state.resourceCsp
        ? `no violations; _meta.ui.csp honored: ${JSON.stringify(state.resourceCsp)}`
        : "no violations under the default host policy; no frame-ancestors restrictions";
    }
    checks.push({ id: "csp", title: "CSP permits embedding & assets", pass, detail });
  }

  // (c) _meta.ui.domain, when declared, matches the origin Claude derives
  {
    const verdict = checkAppDomain(state.resourceDomain, state.serverEndpoint);
    let pass = true;
    let status: CheckStatus | undefined;
    let detail: string;
    switch (verdict.state) {
      case "absent":
        detail =
          "no _meta.ui.domain — the app still renders, but hosts mint a fresh " +
          "sandbox origin per render, so an API server cannot allowlist it";
        break;
      case "match":
        detail = `matches the origin derived from this endpoint (${verdict.expected})`;
        break;
      case "no-endpoint":
        detail = `declared "${verdict.got}"; stdio target has no endpoint URL to derive the expected value from`;
        break;
      case "mismatch":
        if (profile && !profile.honoursUiDomain) {
          // This host is not reported to derive/enforce the Claude-scheme
          // domain, so a mismatch is informational under this profile.
          status = "info";
          detail =
            `declared "${verdict.got}" does not match the Claude-derived "${verdict.expected}", ` +
            `but the ${profile.name} profile does not model _meta.ui.domain enforcement ` +
            "(the format is host-specific; only Claude hosts are reported to derive this value)";
        } else {
          pass = false;
          detail =
            `declared "${verdict.got}" but this endpoint derives "${verdict.expected}" — ` +
            (verdict.nearMiss
              ? `that value is the hash of the same URL ${verdict.nearMiss}; recompute it from the exact URL the connector was added with. `
              : "") +
            "Claude refuses to mount the iframe on any mismatch (silently, beyond a generic error). " +
            "Other hosts use their own format — this check is Claude-specific.";
        }
        break;
    }
    checks.push({ id: "ui-domain", title: "_meta.ui.domain origin", pass, detail, ...(status ? { status } : {}) });
  }

  // (d) ui/initialize handshake completed within 3s of HTML injection
  {
    let pass = false;
    let detail: string;
    let ms: number | undefined;
    if (state.htmlInjectedAt === undefined) {
      detail = "app HTML was never injected into the sandbox (earlier failure)";
    } else if (state.uiInitializeRespondedAt === undefined) {
      detail =
        state.uiInitializeAt !== undefined
          ? "ui/initialize request seen but no response completed"
          : `no ui/initialize request from the app within ${UI_INITIALIZE_DEADLINE_MS} ms — ` +
            "the app never connected (check for JS errors in the log; is the App Bridge bundled?)";
    } else if (state.uiInitializeError !== undefined) {
      ms = state.uiInitializeRespondedAt - state.htmlInjectedAt;
      detail =
        `the host REJECTED the app's ui/initialize (${state.uiInitializeError}) — ` +
        "appInfo and appCapabilities are both required in the params. An app that sends " +
        "ui/notifications/initialized without awaiting this reply runs on regardless, so " +
        "the later checks can still look healthy while a real client has no connected app.";
    } else {
      ms = state.uiInitializeRespondedAt - state.htmlInjectedAt;
      pass = ms <= UI_INITIALIZE_DEADLINE_MS;
      const viewToolsNote = state.viewToolsCapability
        ? `; view tools capability declared (${JSON.stringify(state.viewToolsCapability)})`
        : "";
      detail = pass
        ? `handshake completed in ${ms} ms${viewToolsNote}`
        : `handshake took ${ms} ms (deadline ${UI_INITIALIZE_DEADLINE_MS} ms)${viewToolsNote}`;
    }
    checks.push({ id: "ui-initialize", title: "ui/initialize handshake", pass, detail, ms });
  }

  // (e) ui/ready (ui/notifications/initialized) within 5s of HTML injection
  {
    let pass = false;
    let detail: string;
    let ms: number | undefined;
    if (state.htmlInjectedAt === undefined) {
      detail = "app HTML was never injected into the sandbox (earlier failure)";
    } else if (state.uiReadyAt === undefined) {
      detail =
        `no ui/notifications/initialized within ${UI_READY_DEADLINE_MS} ms — ` +
        "the app initialized but never signaled ready (App.connect() not completing?)";
    } else {
      ms = state.uiReadyAt - state.htmlInjectedAt;
      pass = ms <= UI_READY_DEADLINE_MS;
      const viewChangesNote = state.viewToolChanges
        ? `; ${state.viewToolChanges} view notifications/tools/list_changed`
        : "";
      detail = pass
        ? `app signaled ready in ${ms} ms${viewChangesNote}`
        : `app signaled ready after ${ms} ms (deadline ${UI_READY_DEADLINE_MS} ms)${viewChangesNote}`;
    }
    checks.push({ id: "ui-ready", title: "ui/ready notification", pass, detail, ms });
  }

  // (f) at least one app-initiated tools/call returned a non-error result
  {
    const okCall = state.appToolCalls.find((c) => !c.isError);
    const failCalls = state.appToolCalls.filter((c) => c.isError);
    let pass = false;
    let detail: string;
    if (okCall) {
      pass = true;
      detail = `app called "${okCall.name}" → non-error result (${state.appToolCalls.length} app call(s) total)`;
    } else if (failCalls.length > 0) {
      detail = `app made ${failCalls.length} tools/call(s), all returned errors (first: "${failCalls[0].name}")`;
    } else if (state.appToolCallAttempts > 0) {
      detail =
        `app sent ${state.appToolCallAttempts} tools/call request(s) but the host REJECTED them ` +
        `(no serverTools capability/handler — see "Method not found" in the log)` +
        (state.mode === "strict" ? "; this is the strict/3p-mode silent failure" : "");
    } else {
      detail =
        "no app-initiated tools/call observed" +
        (state.interactNote ? ` — ${state.interactNote}` : "") +
        (state.mode === "strict"
          ? " (strict mode: host advertises no serverTools capability)"
          : " (use --click <text> to press a specific control in the app)");
    }
    checks.push({ id: "tool-call", title: "app-initiated tools/call", pass, detail });
  }

  // (g) protocol revision — negotiated cleanly, and 2026-07-28 servers honor
  // the server/discover MUST
  {
    const n = state.negotiated;
    let pass = true;
    let detail: string;
    if (!n) {
      pass = false;
      detail = "no negotiation outcome recorded (connection failed earlier)";
    } else if (n.revision === "2026-07-28" && !n.discoverImplemented) {
      pass = false;
      detail =
        `server claims 2026-07-28 (stateless requests succeed) but ` +
        `${n.notes[0] ?? "server/discover is not implemented"} — ` +
        "the 2026-07-28 revision makes server/discover a MUST";
    } else if (n.revision === "2026-07-28") {
      const extras = n.notes.length > 0 ? `; ${n.notes.join("; ")}` : "";
      detail = `negotiated 2026-07-28 via server/discover${extras}`;
    } else {
      const discoverPart = n.notes[0] ?? "server/discover not implemented";
      detail =
        `negotiated 2025-11-25 via initialize (legacy path); ${discoverPart} ` +
        "(legitimate during the 12-month deprecation window)";
    }
    checks.push({ id: "protocol-revision", title: "protocol revision", pass, detail });
  }

  // (h) the server declares the UI extension. The binding on the tool is not
  // the declaration: ext-apps' registerAppTool/registerAppResource set _meta and
  // the resource mime type and register no capability, so a server can serve a
  // perfect ui:// resource and still never be offered a frame by a host that
  // gates on the extension (claude-ai-mcp#165).
  {
    const n = state.negotiated;
    const advertised = n?.uiExtensionAdvertised;
    const where =
      n?.revision === "2026-07-28"
        ? "server/discover capabilities.extensions"
        : "the initialize result's capabilities.extensions";
    let status: CheckStatus;
    let detail: string;
    if (advertised === true) {
      status = "pass";
      detail = `server declares io.modelcontextprotocol/ui in ${where}`;
    } else if (advertised === false) {
      status = "fail";
      detail =
        `server does NOT declare io.modelcontextprotocol/ui in ${where} — ` +
        "a host that gates on the extension will fetch nothing and mount nothing, " +
        "which looks identical to a render bug. registerAppTool/registerAppResource " +
        "do not declare it for you; set it on the server's own capabilities";
    } else {
      status = "skip";
      detail =
        "could not read the server's capabilities" +
        (n ? " on this connection path" : " (connection failed earlier)") +
        " — the declaration is unverified, not absent";
    }
    checks.push({
      id: "ui-extension-declared",
      title: "server declares io.modelcontextprotocol/ui",
      pass: status !== "fail",
      status,
      detail,
    });
  }

  // (14) @modelcontextprotocol/ext-apps v2.2.0 metadata placement, schema,
  // deprecations, and ui/set-view-state / --remount round-trip reporting.
  checks.push(evaluateUiMetadataV220Check(state));

  return checks;
}

/**
 * Check 14 — validate v2.2.0 tool/resource _meta.ui placement and schema,
 * report deprecated v2.x fields without failing, and summarize observed
 * ui/set-view-state persistence and --remount restoration.
 */
export function evaluateUiMetadataV220Check(state: HarnessState): CheckResult {
  const result = resultFor("ui-metadata-v220", "v2.2.0 metadata & viewState");
  const errors: string[] = [];
  const notes: string[] = [];

  const toolMeta = isPlainObject(state.toolMeta) ? state.toolMeta : undefined;
  const toolUi = toolMeta && isPlainObject(toolMeta.ui) ? toolMeta.ui : undefined;

  if (toolUi) {
    // (a) resource-only _meta.ui keys misplaced on the tool
    const misplaced = RESOURCE_ONLY_UI_KEYS.filter(
      (k) => Object.prototype.hasOwnProperty.call(toolUi, k) && toolUi[k] !== undefined,
    );
    if (misplaced.length > 0) {
      errors.push(
        `tool declares resource-only _meta.ui key(s) [${misplaced.join(", ")}] — move them to the ui:// resource _meta.ui`,
      );
    }

    // (d) tool _meta.ui.visibility
    if (toolUi.visibility !== undefined) {
      if (!Array.isArray(toolUi.visibility)) {
        errors.push(`tool _meta.ui.visibility must be an array of model|app`);
      } else {
        const badVis = toolUi.visibility.filter(
          (v) => typeof v !== "string" || !VALID_TOOL_VISIBILITY.has(v),
        );
        if (badVis.length > 0) {
          errors.push(
            `tool _meta.ui.visibility contains invalid value(s) [${badVis.map((v) => JSON.stringify(v)).join(", ")}] (allowed: model, app)`,
          );
        }
      }
    }

    // (e) tool _meta.ui.entrypoints
    if (toolUi.entrypoints !== undefined) {
      if (!Array.isArray(toolUi.entrypoints)) {
        errors.push(`tool _meta.ui.entrypoints must be an array of { type } objects`);
      } else {
        for (let i = 0; i < toolUi.entrypoints.length; i++) {
          const ep = toolUi.entrypoints[i];
          if (!isPlainObject(ep) || typeof ep.type !== "string" || !isValidEntrypointType(ep.type)) {
            errors.push(
              `tool _meta.ui.entrypoints[${i}] must have type "global", "thread", or "<reverse-domain>/<name>" (got ${JSON.stringify(ep)})`,
            );
          }
        }
      }
    }
  }

  // (b) resource display modes & prefersBorder
  const rawModes = state.resourceAvailableDisplayModes;
  let validModesList: string[] | undefined;
  if (rawModes !== undefined) {
    if (!Array.isArray(rawModes)) {
      errors.push(
        `resource _meta.ui.availableDisplayModes must be an array of inline|fullscreen|pip (got ${JSON.stringify(rawModes)})`,
      );
    } else {
      const badModes = rawModes.filter(
        (m) => typeof m !== "string" || !VALID_DISPLAY_MODES.has(m),
      );
      if (badModes.length > 0) {
        errors.push(
          `resource _meta.ui.availableDisplayModes contains invalid mode(s) [${badModes.map((m) => JSON.stringify(m)).join(", ")}] (allowed: inline, fullscreen, pip)`,
        );
      } else {
        validModesList = rawModes as string[];
      }
    }
  }

  const rawPref = state.resourcePreferredDisplayMode;
  if (rawPref !== undefined) {
    if (typeof rawPref !== "string" || !VALID_DISPLAY_MODES.has(rawPref)) {
      errors.push(
        `resource _meta.ui.preferredDisplayMode ${JSON.stringify(rawPref)} must be one of inline|fullscreen|pip`,
      );
    } else if (validModesList && !validModesList.includes(rawPref)) {
      errors.push(
        `resource _meta.ui.preferredDisplayMode "${rawPref}" is not listed in availableDisplayModes [${validModesList.join(", ")}]`,
      );
    } else if (rawModes !== undefined && Array.isArray(rawModes) && !rawModes.includes(rawPref)) {
      errors.push(
        `resource _meta.ui.preferredDisplayMode "${rawPref}" is not listed in availableDisplayModes`,
      );
    }
  }

  if (state.resourcePrefersBorder !== undefined && typeof state.resourcePrefersBorder !== "boolean") {
    errors.push(
      `resource _meta.ui.prefersBorder must be a boolean (got ${JSON.stringify(state.resourcePrefersBorder)})`,
    );
  }

  // (c) resource _meta.ui.permissions
  if (state.resourcePermissions !== undefined) {
    if (!isPlainObject(state.resourcePermissions)) {
      errors.push(`resource _meta.ui.permissions must be a plain object`);
    } else {
      for (const [key, val] of Object.entries(state.resourcePermissions)) {
        if (!VALID_PERMISSION_KEYS.has(key)) {
          errors.push(
            `resource _meta.ui.permissions key "${key}" is invalid (allowed: camera, microphone, geolocation, clipboardWrite)`,
          );
        } else if (!isPlainObject(val) || Object.keys(val).length > 0) {
          errors.push(
            `resource _meta.ui.permissions.${key} must be {} (got ${JSON.stringify(val)})`,
          );
        }
      }
    }
  }

  // Deprecation notices (non-failing)
  if (state.deprecatedAppDisplayModes !== undefined) {
    notes.push(
      "deprecated: appCapabilities.availableDisplayModes sent in ui/initialize (move to resource _meta.ui.availableDisplayModes)",
    );
  }
  if (
    toolMeta &&
    Object.prototype.hasOwnProperty.call(toolMeta, "ui/resourceUri") &&
    !(toolUi && typeof toolUi.resourceUri === "string" && toolUi.resourceUri.length > 0)
  ) {
    notes.push(
      'deprecated: flat _meta["ui/resourceUri"] on tool (migrate to _meta.ui.resourceUri)',
    );
  }

  // View state persistence & remount summary
  const saves = state.viewStateSaves ?? 0;
  const clears = state.viewStateClears ?? 0;
  if (saves > 0 || clears > 0) {
    const parts: string[] = [];
    if (saves > 0) {
      parts.push(
        `${saves} save(s)${state.viewStateLastBytes !== undefined && state.viewStateLastBytes !== null && state.viewStateCurrentPresent !== false ? ` (${state.viewStateLastBytes} bytes)` : ""}`,
      );
    }
    if (clears > 0) parts.push(`${clears} clear(s)`);
    notes.push(`viewState: ${parts.join(", ")}`);
  }

  if (state.remount) {
    if (state.remount.error) {
      errors.push(`remount failed: ${state.remount.error}`);
    } else if (state.remount.completed && state.remount.restoredMatches === false) {
      errors.push("remount viewState mismatch: ui/initialize hostContext.viewState did not match last saved state");
    } else if (state.remount.completed && state.remount.restoredMatches === true) {
      notes.push(
        state.remount.hasState
          ? `remount restored viewState (${state.remount.restoredBytes ?? 0} bytes)`
          : "remount restored cleared viewState (null)",
      );
    } else if (state.remount.completed) {
      notes.push("remount completed");
    } else if (state.remount.requested) {
      notes.push("remount skipped (initial ui/ready did not complete)");
    }
  }

  if (errors.length > 0) {
    return result("fail", [...errors, ...notes].join("; "));
  }
  return result("pass", notes.length > 0 ? notes.join("; ") : "valid v2.2.0 metadata");
}

/**
 * Checks 8-10 — only evaluated under --profile. Statuses: pass/fail/info/skip;
 * info and skip never count as failures.
 */
export function evaluateProfileChecks(
  state: HarnessState,
  profile: ProfileDescriptor,
  windowSec: number,
): CheckResult[] {
  const checks: CheckResult[] = [];
  const push = (
    id: CheckResult["id"],
    title: string,
    status: CheckStatus,
    detail: string,
    ms?: number,
  ) => checks.push({ id, title, pass: status !== "fail", status, detail, ms });

  // (8) tool-result redelivery — ext-apps#750 symptom 1
  {
    const sc = state.secondCall;
    if (!sc || sc.skipped) {
      push("tool-result-redelivery", "tool-result redelivery", "skip",
        sc?.skipped ?? "second tools/call was never attempted (earlier failure)");
    } else if (state.firstToolResultDeliveredAt === undefined) {
      push("tool-result-redelivery", "tool-result redelivery", "skip",
        "tool-result #1 never reached the app (see earlier checks) — redelivery unobservable");
    } else if (sc.withheld) {
      push("tool-result-redelivery", "tool-result redelivery", "fail",
        `app received tool-result #1 but the ${profile.name} profile models a host that does ` +
        "not redeliver tool-result after further tools/call (ext-apps#750 symptom 1) — " +
        "the app is left showing stale state");
    } else if (sc.resultIsError) {
      push("tool-result-redelivery", "tool-result redelivery", "fail",
        `second tools/call ${sc.resultErrorMsg ? `threw (${sc.resultErrorMsg})` : "returned isError"} — ` +
        "the server emits a usable tool-result only on the first call" +
        (sc.deliveredAt !== undefined ? " (the error result was still delivered to the app)" : ""));
    } else if (sc.deliveredAt !== undefined) {
      const ms = sc.sentAt !== undefined ? sc.deliveredAt - sc.sentAt : undefined;
      push("tool-result-redelivery", "tool-result redelivery", "pass",
        `second tool-result observed after ${ms ?? "?"}ms (${sc.label ?? "varied arguments"})`, ms);
    } else {
      push("tool-result-redelivery", "tool-result redelivery", "fail",
        "app mounted and received tool-result #1 but no tool-result after the second " +
        `tools/call (${windowSec.toFixed(1)}s) — this is symptom 1 in ext-apps#750`);
    }
  }

  // (9) multi-instance isolation — ext-apps#750 symptom 3
  {
    const i2 = state.instance2;
    if (!i2 || i2.skipped) {
      push("multi-instance-isolation", "multi-instance isolation", "skip",
        i2?.skipped ?? "second instance was never attempted (earlier failure)");
    } else if (i2.uiInitializeRespondedAt === undefined) {
      push("multi-instance-isolation", "multi-instance isolation",
        i2.mountedAt === undefined ? "skip" : "fail",
        i2.mountedAt === undefined
          ? "instance #2 was never injected into a sandbox (earlier failure)"
          : `instance #2 never completed the ui/initialize handshake (${windowSec.toFixed(1)}s) — ` +
            "the view cannot be mounted twice in one page");
    } else if (i2.uiInitializeError !== undefined) {
      push("multi-instance-isolation", "multi-instance isolation", "fail",
        `instance #2's ui/initialize was REJECTED (${i2.uiInitializeError}) — ` +
        "isolation cannot be judged because the second instance never connected");
    } else if (i2.leaksOn1 + i2.leaksOn2 > 0) {
      const parts: string[] = [];
      if (i2.leaksOn2 > 0) parts.push(`instance #2 received ${i2.leaksOn2} message(s) addressed to instance #1`);
      if (i2.leaksOn1 > 0) parts.push(`instance #1 received ${i2.leaksOn1} message(s) addressed to instance #2`);
      push("multi-instance-isolation", "multi-instance isolation", "fail",
        parts.join("; ") + " — cross-instance state is shared (ext-apps#750 symptom 3)");
    } else {
      const ms = i2.mountedAt !== undefined ? i2.uiInitializeRespondedAt - i2.mountedAt : undefined;
      push("multi-instance-isolation", "multi-instance isolation", "pass",
        "two distinct ui/initialize handshakes completed; no cross-instance postMessage observed", ms);
    }
  }

  // (10) external navigation — informational under spec, FAIL only when the
  // profile grants popups and navigation is nonetheless blocked
  {
    const np = state.navProbe;
    if (!np) {
      push("external-navigation", "external navigation", "skip",
        "navigation probe did not run (app frame never became available)");
    } else if (np.error) {
      push("external-navigation", "external navigation", "skip", np.error);
    } else {
      const outcome = `window.open ${np.windowOpen ?? "not attempted"}, target=_blank ${np.anchor ?? "not attempted"}`;
      const opened = np.windowOpen === "opened" || np.anchor === "opened";
      if (!np.popupsAllowed) {
        if (opened) {
          push("external-navigation", "external navigation", "fail",
            `navigation was NOT blocked although this profile grants no allow-popups (${outcome})`);
        } else {
          push("external-navigation", "external navigation", "info",
            `blocked by sandbox (no allow-popups) — ${outcome}`);
        }
      } else if (opened) {
        push("external-navigation", "external navigation", "pass",
          `${outcome} (allow-popups granted by this profile)`);
      } else if (np.sandboxConsoleSeen) {
        push("external-navigation", "external navigation", "fail",
          `blocked at the sandbox level although popupsAllowed=true — the profile's sandbox ` +
          `tokens do not grant allow-popups (${outcome})`);
      } else {
        push("external-navigation", "external navigation", "fail",
          `blocked, but not by the sandbox — a browser-level popup block (no sandbox console ` +
          `message seen), so the sandbox attribute is not the cause (${outcome})`);
      }
    }
  }

  return checks;
}

/** Result builder for the two standalone checks (11 and 12), which each own a
 * single id and title. `blocking` forces exit 1 on a verdict that absolves the
 * app; see profile-run.ts. */
function resultFor(id: CheckResult["id"], title: string) {
  return (status: CheckStatus, detail: string, blocking?: boolean): CheckResult => ({
    id, title, pass: status !== "fail", status, detail, ...(blocking ? { blocking: true } : {}),
  });
}

/**
 * Check 11 — aggregator-safe tool names. Returns null unless a name rewrite is
 * active (`--aggregator`, or a descriptor's `toolNameRewrite`): aggregation is
 * a deployment shape, not something the spec requires of an app, so the check
 * does not exist on a bare `spec` run.
 */
export function evaluateAggregatorCheck(state: HarnessState): CheckResult | null {
  const agg = state.aggregator;
  if (!agg) return null;
  const result = resultFor("aggregator-safe-tool-names", "aggregator-safe tool names");

  const bare = agg.appCalls.filter((c) => c.bare);
  if (bare.length > 0) {
    // #745's report is an app calling a SIBLING tool, so name what the host
    // advertises for the name it actually sent when that tool exists.
    const advertised = bare[0].advertisedFor ?? agg.advertised;
    return result(
      "fail",
      `app sent tools/call name="${bare[0].name}" but the host advertised "${advertised}" in ` +
        "hostContext.toolInfo.tool.name; a namespacing aggregator answers -32043 for the bare name " +
        "and every interaction after mount fails (ext-apps#745, #753)",
    );
  }
  if (agg.appCalls.length === 0) {
    // Check 6 already reports an app that never called a tool — one cause,
    // one failure.
    return result(
      "skip",
      "the app never initiated a tools/call, so no name was addressed (see check 6)",
    );
  }
  const calls = `(${agg.appCalls.length} app call(s), 0 bare)`;
  if (agg.advertised === agg.upstream) {
    return result("pass",
      `tool name "${agg.upstream}" already carries the "${agg.separator}" separator, so nothing ` +
      `was re-prefixed; the app used it as advertised ${calls}`);
  }
  // #745 names both routes to the host's name as correct, so say which one.
  const source = agg.listedViaBridge
    ? "from tools/list through the bridge"
    : "from hostContext.toolInfo";
  return result("pass", `app resolved "${agg.advertised}" ${source} ${calls}`);
}

/**
 * Check 12 — are the origins the server declared in `_meta.ui.csp` actually
 * reachable from inside the sandbox? Check 2 only reports violations the app
 * happened to provoke; this asks the question directly.
 *
 * Every request is answered by a local Playwright route, so "reachable" means
 * the sandbox policy let the request out, never that the origin exists.
 */
export function evaluateCspProbeCheck(state: HarnessState): CheckResult | null {
  const probe = state.cspProbe;
  if (!probe) return null;
  const result = resultFor("resource-csp-effective", "declared CSP origins reachable");

  if (probe.skipped) return result("skip", probe.skipped);
  if (probe.pending) return result("skip", "the probe did not settle before the window closed");

  const reachable = probe.results.filter((r) => r.outcome === "allowed");
  const notes = probeNotes(probe);
  const tally = `${reachable.length}/${probe.results.length} reachable`;

  if (reachable.length === probe.results.length) {
    const listed = probe.results.map((r) => `${r.kind} ${r.declared}`).join("; ");
    return result("pass", [`${tally} inside the sandbox (${listed})`, ...notes].join("; "));
  }

  const blocked = probe.results
    .filter((r) => r.outcome !== "allowed")
    .map((r) =>
      r.outcome === "blocked"
        ? `${r.directive ?? "CSP"} blocked ${r.url}`
        : `no verdict for ${r.url} within the probe window`,
    )
    .join(", ");
  // A probe that never came back is not evidence of a block, and must not fail
  // a run on its own: that would make a slow machine look like a broken app.
  if (probe.results.every((r) => r.outcome !== "blocked")) {
    return result(
      "info",
      [
        `${tally}; ${blocked}. The probe reached no verdict in time, which says ` +
          `nothing either way about the declaration.`,
        ...notes,
      ].join(" "),
    );
  }
  const attribution = probe.appliesResourceCsp
    ? "This profile does apply _meta.ui.csp, so the block is not the host knob. " +
      "The declared entry does not cover the request that was made."
    : "This host does not apply _meta.ui.csp (ext-apps#761); the app is correct.";
  return result(
    "fail",
    [`${tally}; ${blocked}. ${attribution}`, ...notes].join(" "),
    true,
  );
}

function probeNotes(probe: NonNullable<HarnessState["cspProbe"]>): string[] {
  const notes: string[] = [];
  const wildcards = probe.results.filter((r) => r.wildcard);
  if (wildcards.length > 0) {
    notes.push(`wildcard ${wildcards.map((r) => `${r.declared} probed as ${r.origin}`).join(", ")}`);
  }
  if (probe.invalid.length > 0) {
    notes.push(
      `${probe.invalid.length} invalid entry/entries not probed ` +
        `(not a probeable origin): ${probe.invalid.join(", ")}`,
    );
  }
  if (probe.capped > 0) {
    notes.push(`${probe.capped} further declared origin(s) not probed (per-list cap)`);
  }
  return notes;
}

export function buildReport(
  state: HarnessState,
  meta: { server: string; tool: string; mode: string },
  profileCtx?: { profile: ProfileDescriptor; windowSec: number },
): CheckReport {
  const checks = profileCtx
    ? [
        ...evaluateChecks(state, profileCtx.profile),
        ...evaluateProfileChecks(state, profileCtx.profile, profileCtx.windowSec),
      ]
    : evaluateChecks(state);
  const aggregatorCheck = evaluateAggregatorCheck(state);
  if (aggregatorCheck) checks.push(aggregatorCheck);
  const cspProbeCheck = evaluateCspProbeCheck(state);
  if (cspProbeCheck) checks.push(cspProbeCheck);
  return {
    ...meta,
    passed: checks.filter((c) => statusOf(c) === "pass").length,
    failed: checks.filter((c) => statusOf(c) === "fail").length,
    checks,
    ...(profileCtx ? { profile: profileCtx.profile.name } : {}),
  };
}
