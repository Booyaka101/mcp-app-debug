/**
 * Unit tests for deterministic McpConn + postMessage cassette record/replay
 * and out-of-order / delayed / dropped / duplicated fault injection.
 *
 * Run: npx tsx test/cassette-unit.ts   (also runs as part of `npm test`)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import {
  CASSETTE_FORMAT,
  CASSETTE_VERSION,
  CassetteFaultError,
  CassetteMissError,
  CassetteRecorder,
  FaultyTransport,
  VirtualTimerAdapter,
  canonicalJson,
  loadCassette,
  mcpRequestKey,
  parseCassette,
  parseFaultSchedule,
  recordMcpConn,
  replayMcpConn,
  replayPostMessageEntries,
  saveCassette,
  serializeCassette,
  type CassettePostMessageEntry,
  type FaultConfig,
  type FaultEvent,
} from "../src/mcp/cassette.js";
import { callToolWithId, reportToolCallId, type McpConn } from "../src/mcp/connect.js";
import { createUnitRunner } from "./unit-helpers.js";

const { assertEq, assertOk, assertRejects, finish } = createUnitRunner();

/* ---------------------------------------------- 1. canonical serialization */

assertEq(
  "canonicalJson sorts nested object keys deterministically",
  canonicalJson({ b: 1, a: { z: 2, y: 3 } }),
  '{"a":{"y":3,"z":2},"b":1}',
);

assertEq(
  "mcpRequestKey ignores param key insertion order",
  mcpRequestKey("tools/call", { name: "forecast", arguments: { unit: "c", city: "Tokyo" } }),
  mcpRequestKey("tools/call", { arguments: { city: "Tokyo", unit: "c" }, name: "forecast" }),
);

/* ------------------------------------- 2. recordMcpConn + JSON/JSONL I/O */

function createStubMcpConn(): McpConn {
  let readCalls = 0;
  let toolCallSeq = 100;
  return {
    transportKind: "streamable-http",
    negotiated: {
      revision: "2026-07-28",
      via: "server/discover",
      discoverImplemented: true,
      uiExtensionAdvertised: true,
      serverInfo: { name: "weather-srv", version: "1.0.0" },
      notes: [],
    },
    async listTools() {
      return {
        tools: [
          {
            name: "forecast",
            inputSchema: { type: "object", properties: { city: { type: "string" } } },
            _meta: { ui: { resourceUri: "ui://weather/app.html" } },
          },
        ],
      };
    },
    async listResources() {
      return { resources: [{ uri: "ui://weather/app.html", name: "app" }] };
    },
    async readResource({ uri }) {
      readCalls++;
      if (readCalls > 1) {
        throw Object.assign(new Error("singleton resource exhausted"), { code: -32002 });
      }
      return {
        contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<html>ok</html>" }],
      };
    },
    async listResourceTemplates() {
      return { resourceTemplates: [] };
    },
    async listPrompts() {
      return { prompts: [] };
    },
    async callTool({ name, arguments: args }) {
      reportToolCallId(++toolCallSeq);
      if (name === "fail-me") {
        throw Object.assign(new Error("upstream boom"), { code: -32000 });
      }
      return { content: [{ type: "text", text: `${name}:${String(args?.city ?? "")}` }] };
    },
    getServerCapabilities: () => ({ tools: {}, resources: {} }),
    getServerVersion: () => ({ name: "weather-srv", version: "1.0.0" }),
    async close() {},
  };
}

let virtualClock = 1000;
const recorder = new CassetteRecorder(
  { serverName: "weather-srv", serverLabel: "http://localhost:3100/mcp", mode: "trusted" },
  () => {
    virtualClock += 15;
    return virtualClock;
  },
);

const recordedConn = recordMcpConn(createStubMcpConn(), recorder);
await recordedConn.listTools();
await recordedConn.listResources();
await recordedConn.readResource({ uri: "ui://weather/app.html" });
await assertRejects(
  "recordMcpConn propagates errors while capturing them",
  () => recordedConn.readResource({ uri: "ui://weather/app.html" }),
  (e) => e instanceof Error && e.message.includes("singleton"),
);
const firstCall = await callToolWithId(recordedConn, { name: "forecast", arguments: { city: "Tokyo" } });
assertEq("recordMcpConn preserves callToolWithId wire id", firstCall.id, 101);
const secondCall = await callToolWithId(recordedConn, { name: "forecast", arguments: { city: "Osaka" } });
assertEq("recordMcpConn captures sequential tool call ids", secondCall.id, 102);
await assertRejects(
  "recordMcpConn records callTool errors with code",
  () => recordedConn.callTool({ name: "fail-me" }),
  (e) => (e as { code?: number })?.code === -32000,
);
recorder.recordPostMessage("app→host", { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, 1);
recorder.recordPostMessage("host→app", { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2026-01-26" } }, 1);
recorder.recordPostMessage("app→host", { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, 1);
recorder.recordPostMessage("host→app", { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { city: "Tokyo" } } }, 1);
recorder.recordPostMessage("host→app", { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [] } }, 1);

const cassette = recorder.toCassette();
assertEq("cassette format and version stamped", [cassette.format, cassette.version], [CASSETTE_FORMAT, CASSETTE_VERSION]);
assertEq("cassette captured all 7 MCP + 5 postMessage entries", cassette.entries.length, 12);
assertEq(
  "cassette entries carry strictly monotonic seq numbers",
  cassette.entries.map((e) => e.seq),
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
);

// Round-trip JSON and JSONL on disk
const tmpDir = await mkdtemp(path.join(tmpdir(), "mcp-app-debug-cassette-unit-"));
try {
  const jsonPath = path.join(tmpDir, "session.json");
  const jsonlPath = path.join(tmpDir, "session.jsonl");
  await saveCassette(jsonPath, cassette);
  await saveCassette(jsonlPath, cassette);
  const fromJson = await loadCassette(jsonPath);
  const fromJsonl = await loadCassette(jsonlPath);
  assertEq("JSON cassette round-trip is identical", fromJson, cassette);
  assertEq("JSONL cassette round-trip is identical", fromJsonl, cassette);

  // Out-of-order JSONL lines are normalized back to seq order on load
  const rawJsonl = serializeCassette(cassette, "jsonl").trim().split("\n");
  const shuffled = [rawJsonl[0], rawJsonl[3], rawJsonl[1], rawJsonl[2]].join("\n");
  const parsedShuffled = parseCassette(shuffled);
  assertEq("parseCassette sorts JSONL entries by seq", parsedShuffled.entries.map((e) => e.seq), [1, 2, 3]);
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}

assertRejects(
  "parseCassette rejects malformed input",
  async () => parseCassette('{"format":"wrong","version":1}'),
  (e) => e instanceof Error && e.message.includes("invalid"),
);

assertRejects(
  "parseFaultSchedule rejects unknown action",
  async () => parseFaultSchedule('[{"action":"explode"}]'),
  (e) => e instanceof Error && e.message.includes("invalid"),
);

/* ------------------------------------------- 3. offline McpConn replay */

{
  const replayed = replayMcpConn(cassette, { strict: true });
  const tools = await replayed.listTools();
  assertEq("replayMcpConn replays listTools offline", tools.tools[0].name, "forecast");
  const res1 = await replayed.readResource({ uri: "ui://weather/app.html" });
  assertEq("replayMcpConn replays first readResource ok", res1.contents[0].text, "<html>ok</html>");
  await assertRejects(
    "replayMcpConn replays sequential second readResource error",
    () => replayed.readResource({ uri: "ui://weather/app.html" }),
    (e) => e instanceof Error && (e as { code?: number }).code === -32002,
  );
  await assertRejects(
    "replayMcpConn strict mode throws CassetteMissError past queue",
    () => replayed.readResource({ uri: "ui://weather/app.html" }),
    (e) => e instanceof CassetteMissError,
  );
  const call1 = await callToolWithId(replayed, { arguments: { city: "Tokyo" }, name: "forecast" });
  assertEq("replayMcpConn matches callTool canonically and restores wire id", call1.id, 101);
  assertEq("replayMcpConn replays callTool result", (call1.result.content as Array<{ text: string }>)[0].text, "forecast:Tokyo");
  await assertRejects(
    "replayMcpConn replays recorded callTool error with code",
    () => replayed.callTool({ name: "fail-me" }),
    (e) => (e as { code?: number })?.code === -32000,
  );
  await replayed.close();
}

/* ------------------------------------- 4. McpConn fault injection modes */

// 4a. Explicit drop + delay + duplicate + out-of-order reorder
{
  const timers = new VirtualTimerAdapter();
  const faults: FaultEvent[] = [];
  const duplicates: Array<{ method: string; result: unknown }> = [];
  const replayed = replayMcpConn(cassette, {
    timers,
    onFault: (ev) => faults.push(ev),
    onDuplicate: (method, _params, result) => duplicates.push({ method, result }),
    faults: {
      schedule: [
        { channel: "mcp", method: "tools/list", at: 1, action: "drop" },
        { channel: "mcp", method: "resources/list", at: 1, action: "delay", delayMs: 40 },
        { channel: "mcp", method: "tools/call", at: 1, action: "reorder", reorderBy: 1, delayMs: 200 },
        { channel: "mcp", method: "tools/call", at: 2, action: "duplicate", copies: 1 },
      ],
    },
  });

  await assertRejects(
    "replayMcpConn drop fault rejects with CassetteFaultError",
    () => replayed.listTools(),
    (e) => e instanceof CassetteFaultError && e.action === "drop",
  );

  let delayedDone = false;
  const delayP = replayed.listResources().then(() => {
    delayedDone = true;
  });
  await Promise.resolve();
  assertEq("replayMcpConn delay fault holds response before due time", delayedDone, false);
  timers.advanceTo(40);
  await delayP;
  assertEq("replayMcpConn delay fault resolves at exact virtual delayMs", delayedDone, true);

  // Concurrent tools/call: call #1 is reordered behind call #2!
  const order: string[] = [];
  const p1 = replayed.callTool({ name: "forecast", arguments: { city: "Tokyo" } }).then((r) => {
    order.push("Tokyo");
    return r;
  });
  const p2 = replayed.callTool({ name: "forecast", arguments: { city: "Osaka" } }).then((r) => {
    order.push("Osaka");
    return r;
  });
  await Promise.all([p1, p2]);
  assertEq("replayMcpConn reorder fault delivers call #2 before call #1", order, ["Osaka", "Tokyo"]);
  assertEq("replayMcpConn duplicate fault fires onDuplicate", duplicates.length, 1);
  assertEq(
    "replayMcpConn records all 4 injected fault actions in order",
    faults.map((f) => f.action),
    ["drop", "delay", "reorder", "duplicate"],
  );
  await replayed.close();
}

/* ------------------------------- 5. postMessage fault injection & replay */

const pmEntries = cassette.entries.filter(
  (e): e is CassettePostMessageEntry => e.channel === "postMessage",
);

// 5a. Explicit out-of-order reorder + drop + duplicate on postMessage cassette entries
{
  const out = await replayPostMessageEntries(pmEntries, {
    schedule: [
      { channel: "postMessage", dir: "host→app", method: "ui/notifications/tool-input", action: "reorder", reorderBy: 1 },
      { channel: "postMessage", dir: "app→host", method: "ui/notifications/initialized", action: "drop" },
      { channel: "postMessage", dir: "host→app", method: "ui/notifications/tool-result", action: "duplicate", copies: 1 },
    ],
  });
  const hostMethods = out.delivered
    .filter((e) => e.dir === "host→app")
    .map((e) => (e.message as { method?: string }).method ?? "(response)");
  const appMethods = out.delivered
    .filter((e) => e.dir === "app→host")
    .map((e) => (e.message as { method?: string }).method ?? "(response)");

  // tool-result is delivered before the reordered tool-input, AND tool-result is duplicated!
  assertEq(
    "postMessage reorder + duplicate delivers tool-result before tool-input",
    hostMethods,
    ["(response)", "ui/notifications/tool-result", "ui/notifications/tool-input", "ui/notifications/tool-result"],
  );
  assertEq(
    "postMessage drop removes ui/notifications/initialized from app->host lane",
    appMethods,
    ["ui/initialize"],
  );
  assertEq("postMessage replay logs 3 injected faults", out.faults.length, 3);
}

// 5b. Seeded deterministic fault injection reproducibility
{
  const cfg: FaultConfig = {
    seed: 20261220,
    dropRate: 0.15,
    duplicateRate: 0.25,
    reorderRate: 0.35,
    delayRate: 0.25,
    maxDelayMs: 30,
  };
  const runA = await replayPostMessageEntries(pmEntries, cfg);
  const runB = await replayPostMessageEntries(pmEntries, cfg);
  assertEq("seeded postMessage fault replay is byte-identical across runs", runA, runB);
  assertOk("seeded fault config injected at least one fault", runA.faults.length > 0);
}

// 5c. FaultyTransport bidirectional test with in-memory loopback transport
{
  const sentToWire: JSONRPCMessage[] = [];
  const receivedByBridge: JSONRPCMessage[] = [];
  const deliveredLog: string[] = [];
  const faultLog: FaultEvent[] = [];
  const timers = new VirtualTimerAdapter();

  const inner: Transport = {
    async start() {},
    async send(msg) {
      sentToWire.push(msg);
    },
    async close() {},
  };

  const faulty = new FaultyTransport(
    inner,
    {
      schedule: [
        { channel: "postMessage", dir: "host→app", method: "m1", action: "reorder", reorderBy: 1, delayMs: 100 },
        { channel: "postMessage", dir: "app→host", method: "a1", action: "drop" },
        { channel: "postMessage", dir: "app→host", method: "a2", action: "duplicate", copies: 1 },
      ],
    },
    {
      timers,
      onFault: (ev) => faultLog.push(ev),
      onDelivered: (dir, msg) => deliveredLog.push(`${dir}:${(msg as { method?: string }).method}`),
    },
  );
  faulty.onmessage = (msg) => receivedByBridge.push(msg);
  await faulty.start();

  await faulty.send({ jsonrpc: "2.0", method: "m1", params: {} });
  await faulty.send({ jsonrpc: "2.0", method: "m2", params: {} });
  inner.onmessage?.({ jsonrpc: "2.0", method: "a1", params: {} });
  inner.onmessage?.({ jsonrpc: "2.0", method: "a2", params: {} });
  await faulty.flush();

  assertEq(
    "FaultyTransport reorders outgoing host->app frames",
    sentToWire.map((m) => (m as { method?: string }).method),
    ["m2", "m1"],
  );
  assertEq(
    "FaultyTransport drops a1 and duplicates a2 on app->host lane",
    receivedByBridge.map((m) => (m as { method?: string }).method),
    ["a2", "a2"],
  );
  assertEq(
    "FaultyTransport onDelivered reflects actual delivered frames only",
    deliveredLog,
    ["host→app:m2", "host→app:m1", "app→host:a2", "app→host:a2"],
  );
  assertEq("FaultyTransport emitted 3 fault events", faultLog.length, 3);
  await faulty.close();
}

finish("cassette unit");
