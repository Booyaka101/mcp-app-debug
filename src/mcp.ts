/**
 * Node-side MCP connection front door: negotiate the protocol revision
 * (src/mcp/negotiate.ts), discover UI-declaring tools, fetch ui:// resources.
 * All server traffic goes through the era-agnostic McpConn interface
 * (src/mcp/connect.ts).
 */
import {
  getToolUiResourceUri,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { Resource, Tool } from "@modelcontextprotocol/sdk/types.js";
import { aggregatorConn, createAggregator, type Aggregator } from "./mcp/aggregator.js";
import {
  loadCassette,
  recordMcpConn,
  replayMcpConn,
  type CassetteMetadata,
  type CassetteRecorder,
  type FaultConfig,
  type FaultEvent,
} from "./mcp/cassette.js";
import {
  targetLabel,
  type ConnectTarget,
  type LiveConnectTarget,
  type McpConn,
} from "./mcp/connect.js";
import { negotiateConnection, type ProtocolChoice } from "./mcp/negotiate.js";

export { targetLabel, type ConnectTarget, type LiveConnectTarget, type McpConn } from "./mcp/connect.js";
export type { ProtocolChoice } from "./mcp/negotiate.js";

export interface ConnectCassetteOptions {
  recorder?: CassetteRecorder;
  faults?: FaultConfig;
  onFault?: (event: FaultEvent) => void;
}

export interface ServerConnection {
  mcp: McpConn;
  serverName: string;
  transportKind: McpConn["transportKind"];
  /** tools under the names the harness advertises (rewritten under --aggregator) */
  tools: Tool[];
  resources: Map<string, Resource>;
  /** set when a tool-name rewrite is active; drives check 11 */
  aggregator?: Aggregator;
  /** set when connected via offline cassette replay */
  cassetteMetadata?: CassetteMetadata;
}

export async function connectToServer(
  target: ConnectTarget,
  protocol: ProtocolChoice,
  log: (message: string) => void,
  /** rewrite every tool name to `<prefix><name>`, as a namespacing gateway does */
  aggregatorPrefix?: string,
  cassetteOpts?: ConnectCassetteOptions,
): Promise<ServerConnection> {
  let mcp: McpConn;
  let serverName: string;
  let cassetteMetadata: CassetteMetadata | undefined;

  if (target.kind === "cassette") {
    const cassette = await loadCassette(target.path);
    cassetteMetadata = cassette.metadata;
    mcp = replayMcpConn(cassette, {
      faults: cassetteOpts?.faults,
      onFault: cassetteOpts?.onFault,
    });
    serverName = cassette.metadata.serverName;
    log(
      `offline cassette replay: loaded ${cassette.entries.length} entry/entries from ${target.path} ` +
        `(recorded server: ${cassette.metadata.serverName}, protocol ${cassette.metadata.negotiated.revision})`,
    );
  } else {
    mcp = await negotiateConnection(target, protocol, log);
    serverName = mcp.getServerVersion()?.name ?? targetLabel(target);
    if (cassetteOpts?.recorder) {
      cassetteOpts.recorder.setMetadata({
        serverName,
        serverLabel: targetLabel(target),
      });
      mcp = recordMcpConn(mcp, cassetteOpts.recorder);
    }
  }

  const toolsList = await mcp.listTools();

  let aggregator: Aggregator | undefined;
  let tools = toolsList.tools;
  if (aggregatorPrefix) {
    const gateway = createAggregator(aggregatorPrefix, tools.map((t) => t.name));
    tools = tools.map((t) => ({ ...t, name: gateway.advertise(t.name) }));
    mcp = aggregatorConn(mcp, gateway);
    aggregator = gateway;
    log(
      `aggregator mode: advertising ${tools.length} tool(s) as "${aggregatorPrefix}<name>" — ` +
        "a call carrying the bare name is answered -32043 (ext-apps#745)",
    );
  }

  // resources/list is optional server-side; UI metadata may live at listing level
  let resources = new Map<string, Resource>();
  try {
    const resourcesList = (await mcp.listResources()) as { resources?: Resource[] };
    resources = new Map((resourcesList.resources ?? []).map((r) => [r.uri, r]));
  } catch {
    // server has no resources capability — resource read will surface errors
  }

  return {
    mcp,
    serverName,
    transportKind: mcp.transportKind,
    tools,
    resources,
    aggregator,
    ...(cassetteMetadata ? { cassetteMetadata } : {}),
  };
}

export interface UiTool {
  tool: Tool;
  resourceUri?: string;
  /** set when _meta.ui.resourceUri exists but is malformed (not ui://) */
  uriError?: string;
}

/** Tools that declare a UI resource (or declare one invalidly). */
export function findUiTools(tools: Tool[]): UiTool[] {
  const result: UiTool[] = [];
  for (const tool of tools) {
    try {
      const uri = getToolUiResourceUri({ _meta: tool._meta });
      if (uri) result.push({ tool, resourceUri: uri });
    } catch (e) {
      result.push({ tool, uriError: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

export interface UiResourceFetch {
  ok: boolean;
  html?: string;
  mimeType?: string;
  bytes?: number;
  csp?: unknown;
  permissions?: unknown;
  domain?: unknown;
  availableDisplayModes?: unknown;
  preferredDisplayMode?: unknown;
  prefersBorder?: unknown;
  error?: string;
}

/**
 * Fetch and validate the ui:// resource, mirroring basic-host getUiResource:
 * exactly one content item, RESOURCE_MIME_TYPE, content-level _meta.ui
 * preferred over listing-level.
 */
export async function fetchUiResource(
  conn: ServerConnection,
  uri: string,
): Promise<UiResourceFetch> {
  let resource;
  try {
    resource = await conn.mcp.readResource({ uri });
  } catch (e) {
    return { ok: false, error: `resources/read failed: ${e instanceof Error ? e.message : e}` };
  }

  if (!resource || resource.contents.length !== 1) {
    return {
      ok: false,
      error: `expected exactly 1 content item, got ${resource?.contents.length ?? 0}`,
    };
  }

  const content = resource.contents[0] as Record<string, unknown>;
  const mimeType = content.mimeType as string | undefined;
  const html =
    typeof content.blob === "string"
      ? Buffer.from(content.blob, "base64").toString("utf-8")
      : (content.text as string | undefined);

  if (html === undefined) {
    return { ok: false, mimeType, error: "resource content has neither text nor blob" };
  }

  const mimeOk = mimeType === RESOURCE_MIME_TYPE;

  // content-level _meta (spec) or meta (Python SDK quirk), else listing-level
  const contentMeta =
    (content._meta as Record<string, unknown> | undefined) ??
    (content.meta as Record<string, unknown> | undefined);
  const listingMeta = (conn.resources.get(uri) as Record<string, unknown> | undefined)?.[
    "_meta"
  ] as Record<string, unknown> | undefined;
  const uiMeta = (contentMeta?.ui ?? listingMeta?.ui) as
    | {
        csp?: unknown;
        permissions?: unknown;
        domain?: unknown;
        availableDisplayModes?: unknown;
        preferredDisplayMode?: unknown;
        prefersBorder?: unknown;
      }
    | undefined;

  return {
    ok: mimeOk,
    html,
    mimeType,
    bytes: Buffer.byteLength(html, "utf-8"),
    csp: uiMeta?.csp,
    permissions: uiMeta?.permissions,
    domain: uiMeta?.domain,
    availableDisplayModes: uiMeta?.availableDisplayModes,
    preferredDisplayMode: uiMeta?.preferredDisplayMode,
    prefersBorder: uiMeta?.prefersBorder,
    error: mimeOk
      ? undefined
      : `unexpected mimeType "${mimeType}" (spec requires "${RESOURCE_MIME_TYPE}")`,
  };
}

/** Default tool arguments from inputSchema `default` values (as basic-host does). */
export function getToolDefaults(tool: Tool): Record<string, unknown> {
  const props = tool.inputSchema?.properties;
  if (!props) return {};
  const defaults: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(props)) {
    if (prop && typeof prop === "object" && "default" in prop) {
      defaults[key] = (prop as { default: unknown }).default;
    }
  }
  return defaults;
}
