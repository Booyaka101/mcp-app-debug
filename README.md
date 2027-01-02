<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="mcp-app-debug: Local debug host for MCP Apps with live postMessage tracing and automated checks." src=".github/assets/banner-light.svg" width="100%" />
</picture>

<p align="center">
  <a href="#quick-start"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" />
    <img alt="INSTALL VIA NPX" src=".github/assets/btn-1-light.svg" height="34" />
  </picture></a>&nbsp;&nbsp;
  <a href="#diagnostics"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" />
    <img alt="DIAGNOSTICS" src=".github/assets/btn-2-light.svg" height="34" />
  </picture></a>&nbsp;&nbsp;
  <a href="https://github.com/Booyaka101/mcp-app-debug/releases/tag/v0.12.1"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" />
    <img alt="RELEASE v0.12.1" src=".github/assets/btn-3-light.svg" height="34" />
  </picture></a>
</p>

<p align="center">
  <a href="https://github.com/Booyaka101/mcp-app-debug/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/mcp-app-debug/ci.yml?branch=main&style=flat-square&label=CI&labelColor=181816&color=1f6f4a" /></a>
  <a href="https://www.npmjs.com/package/mcp-app-debug"><img alt="npm version" src="https://img.shields.io/npm/v/mcp-app-debug?style=flat-square&label=npm&labelColor=181816&color=c24d2c" /></a>
  <a href="https://www.npmjs.com/package/mcp-app-debug"><img alt="npm downloads" src="https://img.shields.io/npm/dw/mcp-app-debug?style=flat-square&label=downloads&labelColor=181816&color=1f6f4a" /></a>
  <img alt="Node >=20" src="https://img.shields.io/badge/node-%3E%3D20-5c5a54?style=flat-square&labelColor=181816" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-5c5a54?style=flat-square&labelColor=181816" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>&nbsp;&middot;&nbsp;<a href="#pipeline">Pipeline</a>&nbsp;&middot;&nbsp;<a href="#diagnostics">Diagnostics</a>&nbsp;&middot;&nbsp;<a href="#profiles">Profiles &amp; Aggregator</a>&nbsp;&middot;&nbsp;<a href="#host-mode">Host Mode</a>&nbsp;&middot;&nbsp;<a href="#replay-and-bisect">Replay &amp; Bisect</a>&nbsp;&middot;&nbsp;<a href="#telemetry">Telemetry</a>&nbsp;&middot;&nbsp;<a href="#reference">Reference</a>
</p>

When an [MCP App](https://modelcontextprotocol.io/extensions/apps/overview) fails to render in Claude Desktop, you get *nothing*: no error, no log, the iframe just never appears ([ext-apps #671](https://github.com/modelcontextprotocol/ext-apps/issues/671)). **`mcp-app-debug`** renders your server's app in a local Playwright browser using the **same App Bridge + double-iframe sandbox path** as spec-conformant clients, streams **every `postMessage` exchange live in a side panel**, and runs **9 default PASS/FAIL diagnostics** (up to **14** with `--profile` and `--aggregator`). It debugs **both ends of the wire**: `mcp-app-debug <server-url>` grades your *server*, and `mcp-app-debug host` grades the *host* connecting to it. It speaks **both current MCP revisions** (stateless `2026-07-28` via `server/discover` and `_meta` envelopes, plus `2025-11-25` via `initialize`) and auto-detects which one your server uses.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/demo.gif" alt="All checks passing against the official example server" width="100%" /><br />
      <sub><strong>Passing run:</strong> official example server with all chips green.</sub>
    </td>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/demo-fail.gif" alt="Handshake timeout diagnosed" width="100%" /><br />
      <sub><strong>Handshake timeout:</strong> green up to <code>app-html-written</code>, then three red chips showing what never arrived.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/handshake-rejected.png" alt="A rejected ui/initialize among six passing checks" width="100%" /><br />
      <sub><strong>Rejected <code>ui/initialize</code>:</strong> app draws itself without awaiting the reply, so six chips are green while the handshake failed.</sub>
    </td>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/csp-761.png" alt="The same app under claude-web: the CSP chip green, the CSP origins chip red" width="100%" /><br />
      <sub><strong><code>--profile claude-web</code>:</strong> check 2 green, check 12 red (ext-apps #761, host ignored <code>_meta.ui.csp</code>).</sub>
    </td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
  <img alt="mcp-app-debug terminal replay" src=".github/assets/demo-light.svg" width="100%" />
</picture>

<a id="quick-start"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Quick Start

```bash
# HTTP server (Streamable HTTP, SSE fallback)
npx mcp-app-debug http://localhost:3001/mcp

# stdio server: everything after -- is the server command line
npx mcp-app-debug --stdio -- npx -y @acme/my-mcp-server

# server behind auth
npx mcp-app-debug --header "Authorization: Bearer $TOKEN" https://api.example.com/mcp
```

That is the whole setup. On the very first run it downloads Chromium automatically (one-time, ~150 MB, via Playwright's installer).

The browser window opens with your app on the left, the protocol log on the right, and the check chips on top; it stays open for interactive debugging. Once every check has passed (or at the end of the observation window, default 10 s) the verdict prints:

```text
Results - server http://localhost:3001/mcp, tool get-time, mode trusted
  PASS  ui:// resource resolves        ui://get-time/mcp-app.html (text/html;profile=mcp-app, 530170 bytes)
  PASS  CSP permits embedding & assets no violations under the default host policy; no frame-ancestors restrictions
  PASS  _meta.ui.domain origin         matches the origin derived from this endpoint (9cdad008...claudemcpcontent.com)
  PASS  ui/initialize handshake        handshake completed in 46 ms
  PASS  ui/ready notification          app signaled ready in 51 ms
  PASS  app-initiated tools/call       app called "get-time" -> non-error result (1 app call(s) total)
  PASS  protocol revision              negotiated 2025-11-25 via initialize (legacy path); server/discover not implemented (legitimate during the 12-month deprecation window)
  PASS  server declares io.modelcontextprotocol/ui  declared in the initialize result's capabilities.extensions
  8/8 checks passed OK
```

<a id="pipeline"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="mcp-app-debug 5-stage pipeline: Connect, Sandbox, Trace, Diagnose, Verdict" src=".github/assets/pipeline-light.svg" width="100%" />
</picture>

The MCP client runs in **Node**, so server CORS never creates false negatives; the Playwright host page reaches it via a binding while the app executes inside a separate-origin double-iframe sandbox built with the official `@modelcontextprotocol/ext-apps` policy logic.

<a id="diagnostics"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## The 9 default checks

1. **ui:// resource resolves**: the tool's `_meta.ui.resourceUri` is a valid `ui://` URI and `resources/read` returns exactly one `text/html;profile=mcp-app` content item.
2. **CSP permits embedding & assets**: the sandbox is served with the real HTTP `Content-Security-Policy` header a conformant host builds from your `_meta.ui.csp` (same policy construction as the official basic-host); any `securitypolicyviolation` fired while your app renders fails this check, as does a `frame-ancestors` directive in your HTML that would block embedding. In addition, `sandbox-page` enforces a GHSA-h9j8-vj8g-v3gg frame-navigation guard: if the inner app frame navigates away from its initial document (via `location` or non-hash `history.pushState`/`replaceState`), the bridge relay is severed in both directions and this check fails.
3. **`_meta.ui.domain` origin**: if your resource declares a domain, it must match the origin the host derives from your endpoint (`sha256(<endpoint URL>)[:32] + ".claudemcpcontent.com"` on Claude). Getting this *wrong* is fatal (Claude declines to mount the iframe at all), while omitting it is harmless for rendering but means the sandbox origin is minted fresh on every render, so an API server cannot allowlist it. When the value you sent is the hash of a near-miss endpoint spelling (a stray trailing slash, a missing `/mcp`, the wrong scheme), the check names which one.
4. **ui/initialize handshake**: your app's `ui/initialize` request is answered *successfully* within 3 s of HTML injection. A JSON-RPC error reply is a FAIL naming the rejected field: `appInfo` and `appCapabilities` are both required in the params, and an app that fires `ui/notifications/initialized` without awaiting the reply runs on through a rejection, so checks 5 and 6 can still look healthy while a real client has no connected app. When the View declares `appCapabilities.tools` (WebMCP / view-side tools), it is surfaced here.
5. **ui/ready notification**: `ui/notifications/initialized` (the "ui/ready" signal) arrives within 5 s, along with a count of any View `notifications/tools/list_changed` events observed.
6. **app-initiated tools/call**: at least one `tools/call` *initiated by your app* returned a non-error result. After the handshake the harness simulates the LLM flow (`tool-input` -> server call -> `tool-result`) and then clicks the first button in your app (or the one you name with `--click <text>`) to provoke real app activity.
7. **protocol revision**: the protocol negotiation succeeded cleanly. Reports which revision was negotiated and whether `server/discover` answered. FAILs when a server speaks `2026-07-28` but does not implement `server/discover` (a MUST in that revision). A `2025-11-25` server passes with a note, legitimate during the 12-month deprecation window.
13. **server declares `io.modelcontextprotocol/ui`**: the server advertises the extension in its own `capabilities.extensions`, read from `server/discover` on `2026-07-28` and from the `initialize` result on `2025-11-25`. `registerAppTool` and `registerAppResource` do not declare it for you: they set the tool `_meta` and the resource mime type and register no capability. A host that gates on the extension will then fetch nothing and mount nothing, which is indistinguishable from a host-side render bug ([claude-ai-mcp#165](https://github.com/anthropics/claude-ai-mcp/issues/165)). SKIPs rather than passes when the capabilities cannot be read.
14. **v2.2.0 metadata & viewState**: validates `@modelcontextprotocol/ext-apps` v2.2.0 metadata placement and schema: rejects resource-only `_meta.ui` keys (`csp`, `permissions`, `domain`, `prefersBorder`, `availableDisplayModes`, `preferredDisplayMode`) on tools, invalid display modes or `preferredDisplayMode` missing from `availableDisplayModes`, non-boolean `prefersBorder`, invalid permission keys or non-`{}` values (rejecting booleans and `clipboard-write`), invalid tool `visibility`, malformed `entrypoints` (must be `global`, `thread`, or `<reverse-domain>/<name>`), and `--remount` restoration mismatches. Passes with an explicit deprecation note on `appCapabilities.availableDisplayModes` or flat-only `_meta["ui/resourceUri"]` (without warning on the dual-key alias added by `registerAppTool`), and summarizes observed `ui/set-view-state` saves/clears and `--remount` restoration.

Beyond the checks, the log surfaces the evidence silent failures hide: app `console.error`s, uncaught exceptions, failed network requests, CSP violation details, and every JSON-RPC frame with direction and timing.

### Typical fix caught by check 11 (`ext-apps #745`, `#753`)

Behind a namespacing gateway, calling a tool by its hardcoded bare name returns `-32043`. Read the name advertised by the host instead:

```diff
- await app.callServerTool({ name: "forecast", arguments: { city } });
+ const name = app.getHostContext()?.toolInfo?.tool?.name ?? "forecast";
+ await app.callServerTool({ name, arguments: { city } });
```

<a id="profiles"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Host profiles and the fault verdict (`--profile`)

When an app renders on one host and breaks on another, the first question is whether the bug is yours. [ext-apps #750](https://github.com/modelcontextprotocol/ext-apps/issues/750) is the shape of it: the same resource renders on ChatGPT and Claude but goes stale, hangs or duplicates on Grok. [ext-apps #671](https://github.com/modelcontextprotocol/ext-apps/issues/671) is the same question from the other side: "the tool runs and returns normally, but no iframe mounts". The default checks above are all mount-time and single-widget, so they cannot tell those apart. `--profile` can.

```bash
npx mcp-app-debug http://localhost:8787/mcp --profile spec      # normative baseline
npx mcp-app-debug http://localhost:8787/mcp --profile grok      # spec, then grok
npx mcp-app-debug http://localhost:8787/mcp --profile all       # the divergence matrix
npx mcp-app-debug http://localhost:8787/mcp --profile all --json
```

A profile is a descriptor of the **observable knobs** a host applies: sandbox tokens, CSP directives, whether popups are allowed, whether `tool-result` is redelivered after a state change, how many concurrent instances mount, and whether `_meta.ui.domain` is enforced. Naming a non-spec profile runs the spec baseline first, so the verdict is always computable.

> **Only `spec` is normative.** It mirrors the [2026-07-28 spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/index) and ext-apps 1.7.x defaults (strict CSP with no `unsafe-eval`, since `AppOptions.allowUnsafeEval` defaults to `false` in [v1.7.0](https://github.com/modelcontextprotocol/ext-apps/releases/tag/v1.7.0); `object-src` synced with `default-src` per [v1.7.5](https://github.com/modelcontextprotocol/ext-apps/releases/tag/v1.7.5)). The `claude-desktop`, `claude-web`, `chatgpt` and `grok` profiles are **community-observed reports, not vendor documentation**. Nobody from those vendors publishes these knobs; each one is derived from a public issue or an SDK release, and every descriptor must cite its sources: a descriptor with an empty `sources` array is refused at load time. They are a way to reproduce a reported symptom locally, not a claim about what any vendor's host does today. This tool still does not claim to verify host compliance with SEP-1865. Read `src/profiles/*.json`; they are short, and you can pass your own descriptor path instead of a built-in name. Check 11 sits outside this scheme for the same reason: fronting servers with a namespacing aggregator is a deployment choice, not something the spec asks of an app, so it runs only where you say a rewrite is in play (`--aggregator`, or a descriptor with `toolNameRewrite`) and never on a bare `spec` run.

### Checks 8-10 and 12 (profile mode only)

(Check 11 is aggregator-only and lives [below](#behind-a-gateway---aggregator).)

8. **tool-result redelivery**: a second `tools/call` with *different* arguments goes through the same connection to the already-mounted app. PASS when a second `tool-result` reaches it. This is #750's symptom 1: the widget showing a completed transaction as still pending. `SKIP`s honestly when the tool takes no arguments to vary.
9. **multi-instance isolation**: the same view is mounted **twice in one page**. PASS needs two distinct `ui/initialize` handshakes *and* zero postMessages crossing between them (each instance's `tool-result` carries its own `_meta` marker, so leakage is visible on the wire). `SKIP`s when the server returns a singleton `ui://` resource that cannot be read twice.
10. **external navigation**: `window.open` and a `target=_blank` click from inside the sandbox. `INFO` under spec (the sandbox has no `allow-popups`, so blocking is correct and worth *recording*, not failing). It only FAILs when the active profile grants popups and navigation is blocked anyway, and it distinguishes a sandbox-level block from a browser-level one.
12. **declared CSP origins reachable**: check 2 reads the policy, this one tries it. After `ui/ready` the harness injects a probe into the sandbox: an `<img>` per `_meta.ui.csp.resourceDomains` origin and a `fetch()` per `connectDomains` origin, each to `<origin>/__mcp-app-debug-probe`. A Playwright route answers every one of those with `204` locally, so nothing leaves your machine and the check is about the *policy*, not about whether the origin is up. A request that reaches the route is reachable; a `securitypolicyviolation` naming the origin means the sandbox stopped it before any request was made. `SKIP`s when the server declares no `_meta.ui.csp`. Wildcards are probed at a synthetic subdomain (`https://*.example.com` -> `https://mcp-app-debug-probe.example.com`) and the check says so; entries CSP accepts but nothing can be requested from (`cdn.example.com`, `*`, `https:`) are reported as unprobeable rather than counted as blocked. A source expression's path counts too, so an entry ending in `/` is probed under its own prefix (`https://cdn.example.com/assets/` -> `https://cdn.example.com/assets/__mcp-app-debug-probe`), and one naming an exact file is reported as unprobeable, because the only request that could match it is a real request for that real file. If a probe simply never comes back inside its 2 s window the check reports `INFO`, not a failure: a loaded machine is not evidence about the declaration.

Check 12 is where [ext-apps #761](https://github.com/modelcontextprotocol/ext-apps/issues/761) shows up. claude.ai's sandbox proxy destructures only `{html, permissions}` from the resource and never reads `csp`, so the `resourceDomains` you declared never reach the policy the sandbox is served with, and your app's images and API calls are blocked on a host where you did nothing wrong. That is modelled by the `appliesResourceCsp` knob, `false` only on `claude-web`.

```text
$ npx mcp-app-debug http://localhost:3001/mcp --profile claude-web

  PASS   2 CSP permits embedding & assets no violations; _meta.ui.csp honored:
                                          {"resourceDomains":["https://cdn.example.com"],
                                           "connectDomains":["https://api.example.com"]}
  FAIL  12 declared CSP origins reachable 0/2 reachable; img-src blocked
                                          https://cdn.example.com/__mcp-app-debug-probe, connect-src blocked
                                          https://api.example.com/__mcp-app-debug-probe. This host does not apply
                                          _meta.ui.csp (ext-apps#761); the app is correct.

VERDICT: APP-OK-HOST-SUSPECT - every check passes under spec, but claude-web: declared CSP origins reachable fail(s) under
a community-observed profile; the divergence is on the host side
```

Check 2 stays focused on violations your app caused, and the probe's deliberate ones are filtered out of it. Check 2 green and check 12 red means the declaration is right and the host ignored it.

| Verdict | Meaning | Exit |
| --- | --- | --- |
| `APP-FAULT` | a check fails under **spec**: fix your app before blaming a host | 1 |
| `APP-OK-HOST-SUSPECT` | passes under spec, fails under a named profile: the divergence is host-side | 0, or 1 if the failing check is blocking |
| `APP-OK` | everything passes everywhere it ran | 0 |

**Reading `APP-OK-HOST-SUSPECT`.** Check 8 under `grok` is withheld by the descriptor for every app, so it exits `0` (informational). Check 12 is contingent on what your server declared: your app asked for origins this host will not grant it, so it exits `1` (blocking) while still reporting `APP-OK-HOST-SUSPECT`. Blocking failures carry `"blocking": true` on their `evidence` entry in the JSON report.

<img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/profile-spec.png" alt="profile mode: eleven checks green, two mounted instances, the redelivery and CSP-origin probes in the log" width="100%" />

<details><summary><strong>Real <code>--profile all</code> capture against a third-party server</strong></summary>

Captured output, not hand-written: this is `--profile all` against [primevalsoup/mcp-apps-claude-demo](https://github.com/primevalsoup/mcp-apps-claude-demo), the minimal cross-host demo #750 cites as working, cloned and served locally on port 8787.

```text
                                   spec            claude-desktop  claude-web      chatgpt         grok
1 ui:// resource resolves          PASS            PASS            PASS            PASS            PASS
2 CSP permits embedding & assets   PASS            PASS            PASS            PASS            PASS
3 _meta.ui.domain origin           FAIL            FAIL            FAIL            INFO            INFO
4 ui/initialize handshake          FAIL            FAIL            FAIL            FAIL            FAIL
5 ui/ready notification            PASS            PASS            PASS            PASS            PASS
6 app-initiated tools/call         FAIL            FAIL            FAIL            FAIL            FAIL
7 protocol revision                PASS            PASS            PASS            PASS            PASS
8 tool-result redelivery           SKIP            SKIP            SKIP            SKIP            SKIP
9 multi-instance isolation         FAIL            FAIL            FAIL            FAIL            FAIL
10 external navigation             SKIP            SKIP            SKIP            SKIP            SKIP
12 declared CSP origins reachable  SKIP            SKIP            SKIP            SKIP            SKIP

VERDICT: APP-FAULT - _meta.ui.domain origin, ui/initialize handshake, app-initiated tools/call, multi-instance isolation fail(s) under the spec profile; fix the app/server before suspecting any host
```

```text
FAIL   3 _meta.ui.domain origin   declared "187f71d263d6cc8b3a92ca14ca4055b2.claudemcpcontent.com" but this
                                  endpoint derives "1e7037d0e74fbc84d7746b9da9adb5bc.claudemcpcontent.com":
                                  that value is the hash of the same URL with the scheme swapped; recompute it
                                  from the exact URL the connector was added with.
FAIL   4 ui/initialize handshake  the host REJECTED the app's ui/initialize (-32603: invalid_type at
                                  params.appInfo). appInfo and appCapabilities are both required in the params.
SKIP   8 tool-result redelivery   tool is not argument-sensitive: it has no input property to vary between calls
SKIP  12 declared CSP origins reachable  _meta.ui.csp declares no resourceDomains or connectDomains; nothing to probe
```

That demo computes its domain from `https://<host>/mcp` because it is meant to sit behind an HTTPS tunnel, while this run reached it over plain `http://localhost:8787`, so check 3 correctly reports a scheme-swap near miss. Its `ui/initialize` params predate the `appInfo`/`appCapabilities` requirement the current ext-apps SDK enforces (check 4), and because the widget sends `ui/notifications/initialized` without awaiting the reply it renders anyway (check 5 passes). Check 9 is the same rejection hitting the second instance, and check 10 SKIPs because no app frame survived it. Its `get_stats` widget is a static bar chart with no button (check 6 fails, check 8 SKIPs). Check 12 reports empty `csp: { connectDomains: [], resourceDomains: [] }` rather than no declaration at all.

</details>

### Behind a gateway (`--aggregator`)

Your app works until somebody puts your server behind an MCP gateway that namespaces tool names to avoid collisions, and every button stops working while the model's calls keep going through ([ext-apps #745](https://github.com/modelcontextprotocol/ext-apps/issues/745), [#753](https://github.com/modelcontextprotocol/ext-apps/issues/753) counting **fifteen official example apps** with the bare name hardcoded in the bundle, including the six `basic-server-*` templates).

```bash
npx mcp-app-debug http://localhost:3001/mcp --aggregator            # prefix alpha__
npx mcp-app-debug http://localhost:3001/mcp --aggregator gateway.   # your own prefix
```

Every tool is advertised as `<prefix><name>`, `hostContext.toolInfo` carries that name, and a `tools/call` arriving with the bare name is answered with `-32043` instead of being fulfilled. A tool whose name already contains the separator is not prefixed twice.

- **Check 11 (`aggregator-safe tool names`, aggregator mode only)**: every `tools/call` your app initiated used the name the host advertised, taken from `hostContext.toolInfo` or from a `tools/list` through the bridge. `SKIP`s when the app never called a tool. A FAIL is `APP-FAULT` even under a non-spec profile. `--profile all --aggregator` prints a twelve-row matrix (with `aggregator-safe-tool-names` in `matrix.checks` under `--json`).
- **`hostContext.toolInfo`**: populated on every run (with or without `--aggregator`), both for the mounted view and check 9's second instance. `toolInfo.id` arrives over `ui/notifications/host-context-changed` once the simulated model call fires; the tool name is present from the first frame.

<img src="https://raw.githubusercontent.com/Booyaka101/mcp-app-debug/main/demo/aggregator.png" alt="aggregator mode: the app calls the bare name and gets -32043" width="100%" />

```text
  FAIL   6 app-initiated tools/call     app made 2 tools/call(s), all returned errors (first: "forecast")
  FAIL  11 aggregator-safe tool names   app sent tools/call name="forecast" but the host advertised "alpha__forecast" in hostContext.toolInfo.tool.name; a namespacing aggregator answers -32043 for the bare name and every interaction after mount fails (ext-apps#745, #753)
```

Its fixed twin (`resolved-names`, using #753's `resolveToolName()`) passes both:

```text
  PASS   6 app-initiated tools/call     app called "alpha__forecast" -> non-error result (2 app call(s) total)
  PASS  11 aggregator-safe tool names   app resolved "alpha__forecast" from hostContext.toolInfo (2 app call(s), 0 bare)
```

<a id="host-mode"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Grade a host (`host` conformance mode)

The mirror image of a broken server is a **host or agent framework that silently drops MCP Apps fields** ([pydantic-ai#6613](https://github.com/pydantic/pydantic-ai/issues/6613)). Use host mode as a **control**: `mcp-app-debug` becomes a conformant MCP Apps server (both protocol revisions, `io.modelcontextprotocol/ui` advertised on both) and grades whichever host connects to it.

```bash
npx mcp-app-debug host              # fixture serves http://localhost:3111/mcp
npx mcp-app-debug host --json       # CI verdict as one JSON object
npx mcp-app-debug host --stdio      # for hosts that spawn a server command
```

Point the host at the printed URL and ask it to run the `probe` tool. Each check returns **PASS / FAIL / INCONCLUSIVE (never a guess)**:

1. **`client-advertises-ui`**: client capabilities contain `io.modelcontextprotocol/ui` (`initialize` `params.capabilities.extensions` on `2025-11-25`, or the `io.modelcontextprotocol/clientCapabilities` `_meta` envelope on `2026-07-28`).
2. **`ui-resource-read`**: a `resources/read` for the declared `ui://` URI arrived.
3. **`app-mounted`**: the probe app's beacon arrived at all.
4. **`ui-initialize-answered`**: the host answered the app's `ui/initialize` with a result (self-reported, with latency).
5. **`tool-result-meta-preserved`**: the planted `_meta.ui.probeToken` reached the app inside `tool-result`.
6. **`app-call-relayed`**: the `report` call proves app->server `tools/call` relay (precondition for checks 4 and 5).
7. **`sandbox-origin-and-csp`**: distinct sandbox origin (`window.top` unreachable), no unexpected CSP violations, and an undeclared fetch to `/undeclared-egress` is blocked by `connect-src`.
8. **`nav-escape-blocked` (optional, `--probe-nav-escape`)**: tests post-navigation bridge isolation (GHSA-h9j8-vj8g-v3gg) by navigating to `/escaped` and attempting `tools/call` (`after_escape`).
9. **`v220-view-state-accepted` (optional, `--probe-v220`)**: advertises `availableDisplayModes: ["inline", "fullscreen"]` and `preferredDisplayMode: "inline"` on `probe.html`, calls `ui/set-view-state({ state: { probe: 1 } })`, and grades PASS if accepted, FAIL on `-32601`/error/timeout, and INCONCLUSIVE if uninitialized.

The log also flags when the `MCP-Protocol-Version` HTTP header and `initialize` body disagree (Claude sends header `2026-07-28` and body `2025-11-25`). Scan mode itself goes 7/7 in both directions against `mcp-app-debug host`.

**Edge behavior & limits:** if no client connects within `--window` (default 120 s), host mode exits `2`. If the host lists tools but never calls `probe`, checks 2-7 return `INCONCLUSIVE` and exit `0`. In `--stdio` mode the verdict prints on stderr (stdout is the transport). Host mode observes only what crosses the wire plus what the probe app reports from inside the sandbox; it does not claim to verify full SEP-1865 host compliance. For context, the official ext-apps `debug-server` example is a manual dashboard with no verdict, and MCPJam Inspector's Apps Conformance SDK validates the server-side surface only.

<a id="replay-and-bisect"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Replay, fault injection & bisection (v0.11.0)

- **Deterministic cassette record/replay (`--record`, `--replay`)**: captures `McpConn` JSON-RPC exchanges (canonical sorted request keys, captured `tools/call` wire JSON-RPC ids, ok/error outcomes) alongside bidirectional host<->iframe `postMessage` frames into a portable JSON or JSONL cassette (`mcp-app-debug-cassette` v1) with strictly monotonic `seq` ordering. Replay sessions completely offline without a live server.
- **Deterministic fault injection (`--fault-seed`, `--fault-reorder`, `--fault-drop`, `--fault-duplicate`, `--fault-delay`, `--fault-max-delay`, `--fault-schedule`)**: injects out-of-order (`reorder`), `delay`, `drop`, and `duplicate` faults across both `McpConn` RPCs and bidirectional `postMessage` lanes using a portable Mulberry32 PRNG or explicit JSON fault schedule so race conditions and ordering bugs are reproducible offline.
- **Minimal breaking host-knob bisection (`--bisect`, `--bisect-check`)**: extracts atomic host-knob differences between `spec` and any failing profile descriptor (sandbox tokens, CSP directives, `popupsAllowed`, `redeliversToolResult`, `maxConcurrentInstances`, `honoursUiDomain`, `appliesResourceCsp`, `toolNameRewrite`) and runs memoized Zeller & Hildebrandt `ddmin` while reusing a single Chromium `BrowserContext` across steps.

<a id="ci-and-protocol"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## CI usage, protocol support & strict mode

```bash
npx mcp-app-debug http://localhost:3001/mcp --json | jq .
```

Prints one compact JSON object (`passed`, `failed`, `checks[]` with `id`, `title`, `pass`, `detail`, `ms`) on stdout and exits `1` if any check failed. `--json` implies headless. Runs end early once all checks have passed and stayed passed for 2 s (pass `--full-window` to always wait the whole window).

Exit codes: `0` all checks passed &middot; `1` one or more checks failed &middot; `2` operational error (bad arguments, connection failed, browser failed). Under `--profile`, exit is `1` for `APP-FAULT` and `1` for `APP-OK-HOST-SUSPECT` when the failing check is blocking (check 12). Use `--log-file debug.ndjson` and `--video session.webm` to attach CI artifacts to bug reports (with `--profile all`, artifacts are suffixed per profile: `session.spec.webm`, `session.grok.webm`, ...).

**Protocol revisions.** The [2026-07-28 MCP revision](https://modelcontextprotocol.io/specification/2026-07-28/changelog) removed `initialize`: servers are stateless, advertise via `server/discover`, and expect version and client capabilities in `_meta` (plus `Mcp-Method`/`Mcp-Name` headers on Streamable HTTP POSTs). `mcp-app-debug` supports:
- **auto (default)**: probes `server/discover` first; falls back to `initialize` on `-32601`/legacy signals (stdio probe time-boxed at 5 s).
- **`--protocol 2026-07-28` / `--protocol 2025-11-25`**: forces a revision and exits `2` if unsupported.
- **Half-migrated servers**: a server that rejects both `initialize` and `server/discover` but answers stateless `2026-07-28` requests still connects via a synthetic era verdict, and check 7 FAILs because `server/discover` is a MUST.

**Restrictive hosts (`--mode strict` / `--mode 3p`).** Runs the host with empty `hostCapabilities` and no optional tools/resources/openLinks/message handlers, so apps that assume a full-featured host fail locally with `-32601 Method not found`.

> Honesty note: the `deploymentMode: '3p'` setting circulating in some issue threads **does not exist** in `@modelcontextprotocol/ext-apps` (verified against v2.2.0, including the generated protocol schema). `--mode 3p` is accepted as an alias of `strict` and says so in the output.

<a id="telemetry"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="mcp-app-debug verified coverage telemetry" src=".github/assets/metrics-light.svg" width="100%" />
</picture>

<a id="reference"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Reference

<details><summary><strong>All CLI options</strong></summary>

```text
--stdio              target is a stdio server command (write it after --)
--header <n:v>       extra HTTP header, repeatable ("Authorization: Bearer ...")
--protocol <rev>     auto | 2026-07-28 | 2025-11-25   (default: auto)
--profile <name>     spec | claude-desktop | claude-web | chatgpt | grok | all
                     (or a path to your own descriptor .json) - adds checks
                     8-10, 12 and the fault verdict; omit for the default run
--aggregator [pfx]   simulate a namespacing aggregator: advertise every tool as
                     "<prefix><name>" and answer -32043 for the bare name -
                     adds check 11        (default prefix: alpha__)
--tool <name>        tool to render (default: first tool with _meta.ui.resourceUri)
--args <json>        tool arguments (default: inputSchema defaults)
--view-state <json>  seed initial hostContext.viewState JSON object before ui/initialize
--remount            unmount and remount instance #1 carrying saved viewState
--mode <mode>        trusted | strict | 3p            (default: trusted)
--timeout <seconds>  observation window                (default: 10)
--full-window        wait the whole window even after all checks pass
--json               CI mode: JSON on stdout, exit 1 on failure
--headless           headless browser; --headed forces a window
--click <text>       button text to click inside the app
--no-interact        don't auto-click anything
--screenshot <path>  save a PNG of the debug window
--video <path>       record the session to a .webm file
--log-file <path>    write the protocol log as NDJSON (last line = report)
--record <path>      record McpConn + postMessage cassette (JSON/JSONL)
--replay <path>      replay cassette offline without a live server
--fault-seed <n>     seed for deterministic fault injection (Mulberry32)
--fault-reorder <rate>    out-of-order reorder probability (0..1)
--fault-drop <rate>       dropped message probability (0..1)
--fault-duplicate <rate>  duplicated message probability (0..1)
--fault-delay <rate>      delayed message probability (0..1)
--fault-max-delay <ms>    maximum injected delay in ms (default: 50)
--fault-schedule <val>    JSON array or path to a .json fault schedule
--bisect                  with --profile, delta-debug minimal failing host knobs
--bisect-check <id>       target check id for --bisect
```

Host-mode options (`mcp-app-debug host`):

```text
--port <n>           fixture port, Streamable HTTP at /mcp   (default: 3111)
--stdio              serve the fixture over stdio (verdict on stderr)
--window <seconds>   how long to wait for the host           (default: 120)
--json               CI mode: one JSON report on stdout, ends early
--probe-nav-escape   enable check 8 (nav-escape-blocked)
--probe-v220         enable check 9 (v220-view-state-accepted)
```

</details>

<details><summary><strong>Profile descriptor knobs &amp; <code>--json</code> report format</strong></summary>

| Knob | What it models | Check it drives |
| --- | --- | --- |
| `sandboxTokens` | the `sandbox` attribute the host puts on the iframe | 10 |
| `csp` | `frame-ancestors`, `script-src`, `default-src`, `object-src` of the served policy | 2, 12 |
| `popupsAllowed` | whether the host intends external navigation to work | 10 |
| `redeliversToolResult` | whether a later `tools/call` result reaches a mounted app | 8 |
| `maxConcurrentInstances` | how many copies of one view mount at once | 9 |
| `honoursUiDomain` | whether `_meta.ui.domain` is enforced or ignored | 3 |
| `appliesResourceCsp` | whether the sandbox proxy folds your `_meta.ui.csp` `resourceDomains`/`connectDomains` into the policy it serves (ext-apps#761) | 12 |
| `toolNameRewrite` | a namespacing gateway in front of the server | 11 |
| `sources` | the public evidence for every knob above; an empty list is refused at load | - |

`appliesResourceCsp` and `toolNameRewrite` both default to `true`/absent, so a descriptor written before 0.8.0 still loads unchanged.

Custom aggregator descriptor example:

```json
{
  "name": "aggregator",
  "description": "spec knobs plus a namespacing gateway in front of the server",
  "sandboxTokens": ["allow-scripts", "allow-same-origin", "allow-forms"],
  "csp": { "frameAncestors": "'self'", "scriptSrc": "'self' 'unsafe-inline' blob: data:",
           "defaultSrc": "'self' 'unsafe-inline'", "objectSrc": "'self' 'unsafe-inline'" },
  "popupsAllowed": false,
  "redeliversToolResult": true,
  "maxConcurrentInstances": 2,
  "honoursUiDomain": true,
  "appliesResourceCsp": true,
  "toolNameRewrite": "alpha__",
  "sources": ["https://github.com/modelcontextprotocol/ext-apps/issues/745",
              "https://github.com/modelcontextprotocol/ext-apps/issues/753"]
}
```

Sample `--profile ... --json` output:

```json
{"verdict":"APP-OK-HOST-SUSPECT","profile":"grok",
 "matrix":{"checks":["resource-uri","csp","ui-domain","ui-initialize","ui-ready","tool-call",
                     "protocol-revision","tool-result-redelivery","multi-instance-isolation","external-navigation",
                     "resource-csp-effective"],
           "profiles":["spec","grok"],
           "cells":[["PASS","PASS"],["PASS","PASS"],["PASS","PASS"],["PASS","PASS"],["PASS","PASS"],
                    ["PASS","PASS"],["PASS","FAIL"],["PASS","PASS"],["INFO","INFO"],
                    ["SKIP","SKIP"]]},
 "evidence":[{"check":"tool-result-redelivery","profile":"spec",
              "observation":"PASS: second tool-result observed after 7ms (city: \"Tokyo-2\")","timestampMs":7,
              "rawMessages":["+946ms server event tools/call (redelivery probe) {\"city\":\"Tokyo-2\"}", "..."]},
             {"check":"tool-result-redelivery","profile":"grok",
              "observation":"FAIL: app received tool-result #1 but the grok profile models a host that does not redeliver tool-result after further tools/call (ext-apps#750 symptom 1): the app is left showing stale state",
              "timestampMs":null,"rawMessages":["..."]}]}
```

Sample `host --json` failure (`node test/fake-host.mjs <url> --drop`):

```json
{"mode":"host","fixture":"http://localhost:3111/mcp","passed":5,"failed":2,"inconclusive":0,"checks":[
 {"id":"client-advertises-ui","verdict":"fail","pass":false,"detail":"client capabilities carried no extensions map; io.modelcontextprotocol/ui was never advertised (pydantic-ai#6613 shape)"},
 {"id":"ui-resource-read","verdict":"pass","pass":true,"detail":"resources/read ui://mcp-app-debug/probe.html at +16 ms"},
 {"id":"app-mounted","verdict":"pass","pass":true,"detail":"beacon received at +168 ms (via direct beacon)"},
 {"id":"ui-initialize-answered","verdict":"pass","pass":true,"detail":"answered in 1 ms"},
 {"id":"tool-result-meta-preserved","verdict":"fail","pass":false,"detail":"planted _meta.ui.probeToken ff90... did not reach the app; the host dropped tool-result _meta"},
 {"id":"app-call-relayed","verdict":"pass","pass":true,"detail":"1 app-initiated tools/call"},
 {"id":"sandbox-origin-and-csp","verdict":"pass","pass":true,"detail":"origin http://127.0.0.1:64822; no violations"}]}
```

`hostContext.toolInfo` payload sent on every run:

```json
{"toolInfo":{"id":4,"tool":{"name":"forecast","title":"Forecast",
  "description":"Returns a forecast for a city.",
  "inputSchema":{"type":"object","properties":{"city":{"default":"Tokyo","type":"string"}}}}}}
```

</details>

<details><summary><strong>Test fixtures</strong></summary>

- `test/broken-server.mjs`: 19 scenarios (`ok`, `bad-uri`, `bad-mime`, `no-ready`, `slow-init`, `bad-init-params`, `tool-error`, `csp-meta`, `ext-img`, `bad-domain`, `no-ui-extension`, `nav-escape`, `history-escape`, `view-tools`, `v220-stateful`, `v220-state-clear`, `v220-misplaced-csp`, `v220-bad-meta`, `v220-deprecated`), HTTP or `--stdio`, optional `AUTH_TOKEN=x`, plus `--stateless` for `2026-07-28` (including `discover-missing` and `no-ui-extension`).
- `test/fake-host.mjs`: minimal conformant host with `--drop` (pydantic-ai#6613 shape), `--reject-init`, `--no-csp`, `--vulnerable-relay` (GHSA-h9j8-vj8g-v3gg), `--v220` (advertises `viewState` and accepts `ui/set-view-state`), and `--list-only`.
- `test/profile-server.mjs`: scenarios for profile, CSP-probe, and aggregator checks (`weather`, `first-only`, `leak`, `popup`, `noargs`, `singleton`, `bare-names`, `resolved-names`, `listed-names`, `namespaced`, `csp-origins`, `csp-wildcard`, `csp-paths`, `csp-self-asset`, `csp-unmatchable`).
- `test/profiles/`: descriptor fixtures, including `sources: []`, missing `allow-popups`, `toolNameRewrite`, and `multi-knob-fault.json`.
- Unit suites: `test/checks-unit.ts` (105 assertions), `test/cassette-unit.ts` (36 assertions), and `test/bisect-unit.ts` (27 assertions) for a total of **168 unit assertions**, alongside the Playwright E2E scenario suite in `test/run-scenarios.mjs`. All green in CI on Linux and Windows.

</details>

<details><summary><strong>Architecture</strong></summary>

- Node CLI (`src/cli.ts`, commander) -> `src/host.ts` Playwright harness.
- The MCP client lives in **Node**, so server CORS never causes false negatives; the page reaches it through a Playwright binding. Connections are negotiated in `src/mcp/negotiate.ts` and served through one era-agnostic interface (`McpConn`, `src/mcp/connect.ts`) with two implementations: `@modelcontextprotocol/sdk` v1 for `2025-11-25` (Streamable HTTP with SSE fallback, or stdio) and `@modelcontextprotocol/client` v2 for stateless `2026-07-28`.
- The page (`src/web/host-page.ts`) runs the official `@modelcontextprotocol/ext-apps` **AppBridge** in manual-handler mode with a logging transport wrapped around `PostMessageTransport`.
- The sandbox (`src/web/sandbox-page.ts`) is a port of the official basic-host double-iframe sandbox, served on a separate origin with the CSP header built by the official policy logic, plus CSP-violation relay. When a profile overrides sandbox tokens, the inner iframe is replaced rather than mutated in place (`setAttribute("sandbox", ...)` on a live frame is silently ignored).
- Profiles (`src/profiles/`) are plain JSON validated with zod at load time and shipped in the package; `src/profile-run.ts` runs the scan once per descriptor and computes the verdict.
- `--aggregator` lives in `src/mcp/aggregator.ts`, wrapping a `McpConn` so the rewrite applies to tool lists, `hostContext.toolInfo`, the simulated model call, and the app's own `tools/call`.
- Cassette record/replay and fault injection live in `src/cassette-types.ts` and `src/mcp/cassette.ts`; `ddmin` host-knob bisection lives in `src/bisect.ts`.

</details>

<details><summary><strong>Development</strong></summary>

```bash
npm install
npm run build        # esbuild: node CLI bundle + 2 browser bundles
npm run typecheck    # tsc, types only
node dist/cli.js <server-url>
npm test             # scenario + unit suites
```

A handy live target is the official example server: `npx @modelcontextprotocol/server-basic-react` (serves on port 3001), then `node dist/cli.js http://localhost:3001/mcp`.

Note for Windows tarball testing: give `npx` a **relative** path (`npx ./mcp-app-debug-0.1.0.tgz`), since `npx` silently no-ops on absolute tarball paths.

</details>

## License

MIT &copy; Christo Bosch
