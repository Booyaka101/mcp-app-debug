/**
 * Sandbox proxy — port of the official ext-apps basic-host sandbox
 * (examples/basic-host/src/sandbox.ts) with one addition: CSP violations
 * (from both the proxy document and the inner app document) are relayed to
 * the host page as `__mcpAppDebug` messages for check (b).
 *
 * Double-iframe architecture: this file runs in the OUTER iframe on its own
 * origin; it creates the INNER iframe holding the untrusted app HTML and
 * relays postMessages between host and app.
 */
import { buildAllowAttribute } from "@modelcontextprotocol/ext-apps/app-bridge";

const ALLOWED_REFERRER_PATTERN = /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/;

if (window.self === window.top) {
  throw new Error("This file is only to be used in an iframe sandbox.");
}
if (!document.referrer) {
  throw new Error("No referrer, cannot validate embedding site.");
}
if (!document.referrer.match(ALLOWED_REFERRER_PATTERN)) {
  throw new Error(`Embedding domain not allowed in referrer ${document.referrer}.`);
}

const EXPECTED_HOST_ORIGIN = new URL(document.referrer).origin;
const OWN_ORIGIN = new URL(window.location.href).origin;

// Security self-test: window.top MUST be inaccessible (different origin).
try {
  (window.top as Window & { alert: (m: string) => void }).alert(
    "If you see this, the sandbox is not setup securely.",
  );
  throw "FAIL";
} catch (e) {
  if (e === "FAIL") throw new Error("The sandbox is not setup securely.");
  // Expected: SecurityError confirms proper sandboxing.
}

let activeSandboxToken: string | undefined;
let renderEpoch = 0;
let allowRelay = false;
let escaped = false;
let initialLoadSettled = false;
let expectedDoc: Document | null = null;
let baselinePathSearch = "";
let onInnerLoad: (() => void) | null = null;

function relayDebugEvent(event: string, data: Record<string, unknown>): void {
  window.parent.postMessage(
    {
      __mcpAppDebug: event,
      ...data,
      ...(activeSandboxToken ? { sandboxToken: activeSandboxToken } : {}),
    },
    EXPECTED_HOST_ORIGIN,
  );
}

function safePathSearch(win: Window | null | undefined): { ok: true; pathSearch: string; href: string } | { ok: false } {
  try {
    if (!win) return { ok: false };
    const loc = win.location;
    const href = String(loc.href);
    return { ok: true, pathSearch: `${loc.pathname}${loc.search}`, href };
  } catch {
    return { ok: false };
  }
}

function inspectInnerIntegrity(
  docRef: Document | null,
  basePathSearch: string,
): { intact: true; to?: string } | { intact: false; reason: string; to?: string } {
  if (docRef === null) return { intact: true };
  try {
    const curDoc = inner.contentDocument;
    if (curDoc === null) return { intact: false, reason: "cross-origin-navigation" };
    if (curDoc !== docRef) {
      const loc = safePathSearch(inner.contentWindow);
      return { intact: false, reason: "document-replaced", ...(loc.ok ? { to: loc.href } : {}) };
    }
    const loc = safePathSearch(inner.contentWindow);
    if (!loc.ok) return { intact: false, reason: "cross-origin-navigation" };
    if (basePathSearch && loc.pathSearch !== basePathSearch) {
      return { intact: false, reason: "url-changed", to: loc.href };
    }
    return { intact: true, to: loc.href };
  } catch {
    return { intact: false, reason: "cross-origin-navigation" };
  }
}

function tripEscape(reason: string, to?: string): void {
  if (escaped) return;
  escaped = true;
  allowRelay = false;
  relayDebugEvent("inner-navigated", { reason, ...(to ? { to } : {}) });
}

function hookHistory(win: Window | null | undefined, myEpoch: number, basePathSearch: string): void {
  let hist: History | undefined;
  try {
    hist = win?.history;
  } catch {
    return;
  }
  if (!hist) return;
  const allowStateUrl = (method: string, urlArg: unknown): boolean => {
    if (myEpoch !== renderEpoch || escaped) return false;
    if (urlArg === undefined || urlArg === null || urlArg === "") return true;
    try {
      const base = win!.document?.baseURI || win!.location.href;
      const resolved = new URL(String(urlArg), base);
      if (resolved.origin !== OWN_ORIGIN || `${resolved.pathname}${resolved.search}` !== basePathSearch) {
        tripEscape(`history.${method}`, resolved.href);
        return false;
      }
      return true;
    } catch {
      tripEscape(`history.${method}`, String(urlArg));
      return false;
    }
  };
  const wrapHistory = (target: History | undefined) => {
    if (!target || typeof target.pushState !== "function") return;
    const origPush = target.pushState;
    target.pushState = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
      if (!allowStateUrl("pushState", url)) return;
      return origPush.call(this, data, unused, url);
    };
    const origReplace = target.replaceState;
    target.replaceState = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
      if (!allowStateUrl("replaceState", url)) return;
      return origReplace.call(this, data, unused, url);
    };
  };
  wrapHistory(hist);
  try {
    wrapHistory((win as Window & { History?: { prototype: History } })?.History?.prototype);
  } catch {
    // Non-writable History.prototype on locked realms — instance hook still active
  }
}

function canRelay(): boolean {
  if (!allowRelay || escaped) return false;
  const status = inspectInnerIntegrity(expectedDoc, baselinePathSearch);
  if (!status.intact) {
    tripEscape(status.reason, status.to);
    return false;
  }
  return true;
}

function violationListener(where: string) {
  return (e: SecurityPolicyViolationEvent) =>
    relayDebugEvent("csp-violation", {
      where,
      violatedDirective: e.violatedDirective,
      blockedURI: e.blockedURI,
      sourceFile: e.sourceFile,
      lineNumber: e.lineNumber,
    });
}

window.addEventListener("securitypolicyviolation", violationListener("sandbox"));

const DEFAULT_SANDBOX = "allow-scripts allow-same-origin allow-forms";

let inner = document.createElement("iframe");
inner.style.cssText = "width:100%; height:100%; border:none;";
inner.setAttribute("sandbox", DEFAULT_SANDBOX);
document.body.appendChild(inner);

/**
 * A frame's sandbox flags are fixed when its browsing context is created, so
 * setAttribute() on the live iframe would be silently ignored — the document
 * has to be replaced. Only called when the host actually overrides the tokens.
 */
function recreateInnerWithSandbox(sandbox: string): void {
  const replacement = document.createElement("iframe");
  replacement.style.cssText = inner.style.cssText;
  replacement.setAttribute("sandbox", sandbox);
  const allow = inner.getAttribute("allow");
  if (allow) replacement.setAttribute("allow", allow);
  inner.replaceWith(replacement);
  inner = replacement;
}

// Method names per the MCP Apps spec (McpUiSandbox*Notification types)
const RESOURCE_READY_NOTIFICATION = "ui/notifications/sandbox-resource-ready";
const PROXY_READY_NOTIFICATION = "ui/notifications/sandbox-proxy-ready";

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source === window.parent) {
    if (event.origin !== EXPECTED_HOST_ORIGIN) return;

    if (event.data && event.data.method === RESOURCE_READY_NOTIFICATION) {
      const { html, sandbox, permissions, sandboxToken } = event.data.params ?? {};
      if (typeof sandboxToken === "string" && sandboxToken.length > 0) {
        activeSandboxToken = sandboxToken;
      }
      const allowAttribute = buildAllowAttribute(permissions);
      if (allowAttribute) inner.setAttribute("allow", allowAttribute);
      if (typeof sandbox === "string" && sandbox !== inner.getAttribute("sandbox")) {
        if (onInnerLoad) inner.removeEventListener("load", onInnerLoad);
        recreateInnerWithSandbox(sandbox);
      }
      if (typeof html === "string") {
        const myEpoch = ++renderEpoch;
        allowRelay = true;
        escaped = false;
        initialLoadSettled = false;
        expectedDoc = null;
        baselinePathSearch = "";
        if (onInnerLoad) inner.removeEventListener("load", onInnerLoad);

        // document.write (not srcdoc) so the inner doc inherits this page's
        // origin and header-delivered CSP — same as the official sandbox.
        const doc = inner.contentDocument ?? inner.contentWindow?.document;
        if (doc) {
          doc.open();
          const initialLoc = safePathSearch(inner.contentWindow);
          baselinePathSearch = initialLoc.ok ? initialLoc.pathSearch : "";
          hookHistory(inner.contentWindow, myEpoch, baselinePathSearch);
          doc.write(html);
          doc.close();
          expectedDoc = inner.contentDocument;
          // document.open() wipes listeners on the inner window, so attach
          // after close(). Parse-time inline violations are also covered:
          // they fire on this (sandbox) document's policy via the header.
          inner.contentWindow?.addEventListener(
            "securitypolicyviolation",
            violationListener("app"),
          );
          const postClose = inspectInnerIntegrity(expectedDoc, baselinePathSearch);
          if (!postClose.intact) {
            tripEscape(postClose.reason, postClose.to);
          }
        } else {
          inner.srcdoc = html;
        }

        onInnerLoad = () => {
          if (myEpoch !== renderEpoch || escaped) return;
          const status = inspectInnerIntegrity(expectedDoc, baselinePathSearch);
          if (!status.intact) {
            tripEscape(status.reason, status.to);
            return;
          }
          if (!initialLoadSettled) {
            initialLoadSettled = true;
            return;
          }
          tripEscape("inner-load-after-init", status.to);
        };
        inner.addEventListener("load", onInnerLoad);
        relayDebugEvent("app-html-written", { bytes: html.length });
      }
    } else if (inner.contentWindow) {
      if (!canRelay()) return;
      inner.contentWindow.postMessage(event.data, "*");
    }
  } else if (event.source === inner.contentWindow) {
    if (event.origin !== OWN_ORIGIN) return;
    if (!canRelay()) return;
    window.parent.postMessage(event.data, EXPECTED_HOST_ORIGIN);
  }
});

window.parent.postMessage(
  { jsonrpc: "2.0", method: PROXY_READY_NOTIFICATION, params: {} },
  EXPECTED_HOST_ORIGIN,
);
