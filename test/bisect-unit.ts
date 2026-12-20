/**
 * Unit tests for automated minimal-breaking-host-knob bisection via delta
 * debugging (ddmin) in src/profile-run.ts / src/bisect.ts.
 *
 * Uses mock ProfileEvaluator callbacks so every ddmin branch (single-knob
 * fault, multi-knob interaction fault, check isolation, memoization, edge
 * cases) is tested deterministically without launching Chromium.
 *
 * Run: npx tsx test/bisect-unit.ts   (also runs as part of `npm test`)
 */
import {
  applyKnobChanges,
  bisectProfileKnobs,
  ddmin,
  diffProfileKnobs,
  type ProfileEvaluator,
} from "../src/profile-run.js";
import { loadProfile, type ProfileDescriptor } from "../src/profiles/index.js";
import type { CheckReport, CheckResult } from "../src/types.js";
import { createUnitRunner } from "./unit-helpers.js";

const { assertEq, assertOk, finish } = createUnitRunner();

function makeReport(profileName: string, failedIds: CheckResult["id"][]): CheckReport {
  const allIds: CheckResult["id"][] = [
    "resource-uri",
    "csp",
    "ui-domain",
    "ui-initialize",
    "ui-ready",
    "tool-call",
    "protocol-revision",
    "ui-extension-declared",
    "tool-result-redelivery",
    "multi-instance-isolation",
    "external-navigation",
    "resource-csp-effective",
  ];
  const checks: CheckResult[] = allIds.map((id) => {
    const failed = failedIds.includes(id);
    return {
      id,
      title: id,
      pass: !failed,
      status: failed ? "fail" : "pass",
      detail: failed ? `${id} failed` : `${id} ok`,
    };
  });
  return {
    server: "mock://server",
    tool: "weather",
    mode: "trusted",
    profile: profileName,
    passed: checks.filter((c) => c.pass).length,
    failed: checks.filter((c) => !c.pass).length,
    checks,
  };
}

const spec = await loadProfile("spec");
const grok = await loadProfile("grok");
const claudeWeb = await loadProfile("claude-web");

/* ------------------------------------------- 1. diffProfileKnobs & apply */

assertEq(
  "diffProfileKnobs finds grok deltas relative to spec",
  diffProfileKnobs(spec, grok).map((k) => k.id),
  ["redeliversToolResult", "honoursUiDomain"],
);

assertEq(
  "diffProfileKnobs finds claude-web single delta relative to spec",
  diffProfileKnobs(spec, claudeWeb).map((k) => k.id),
  ["appliesResourceCsp"],
);

const customTarget: ProfileDescriptor = {
  ...spec,
  name: "custom-complex",
  sandboxTokens: ["allow-scripts", "allow-same-origin", "allow-popups"],
  csp: {
    ...spec.csp,
    scriptSrc: "'self'",
    objectSrc: "'none'",
  },
  popupsAllowed: true,
  redeliversToolResult: false,
  maxConcurrentInstances: 1,
  honoursUiDomain: false,
  appliesResourceCsp: false,
  toolNameRewrite: "gw__",
};

const complexKnobs = diffProfileKnobs(spec, customTarget);
assertEq(
  "diffProfileKnobs captures sandbox, csp, scalar, and toolNameRewrite changes",
  complexKnobs.map((k) => k.id),
  [
    "sandboxTokens:-allow-forms",
    "sandboxTokens:+allow-popups",
    "csp.scriptSrc",
    "csp.objectSrc",
    "popupsAllowed",
    "redeliversToolResult",
    "maxConcurrentInstances",
    "honoursUiDomain",
    "appliesResourceCsp",
    "toolNameRewrite",
  ],
);

const rebuilt = applyKnobChanges(spec, complexKnobs, customTarget.name);
assertEq("applyKnobChanges reconstructs target sandboxTokens", rebuilt.sandboxTokens, customTarget.sandboxTokens);
assertEq("applyKnobChanges reconstructs target csp", rebuilt.csp, customTarget.csp);
assertEq("applyKnobChanges reconstructs target toolNameRewrite", rebuilt.toolNameRewrite, "gw__");
assertEq("applyKnobChanges does not mutate baseline spec", spec.sandboxTokens.includes("allow-forms"), true);

/* ---------------------------------------------------- 2. pure ddmin tests */

// 2a. Single culprit in 16 elements
{
  const items = Array.from({ length: 16 }, (_, i) => `k${i}`);
  const res = await ddmin(items, async (sub) => sub.includes("k11"));
  assertEq("ddmin finds single culprit among 16 items", res.minimal, ["k11"]);
  assertOk("ddmin finds single culprit in logarithmic evaluations", res.evaluations <= 10, `evals=${res.evaluations}`);
}

// 2b. Pairwise interaction culprit among 12 elements
{
  const items = Array.from({ length: 12 }, (_, i) => `k${i}`);
  const res = await ddmin(items, async (sub) => sub.includes("k2") && sub.includes("k9"));
  assertEq("ddmin finds 2-element interaction culprit among 12 items", res.minimal, ["k2", "k9"]);
  // Verify 1-minimality directly
  for (const el of res.minimal) {
    const without = res.minimal.filter((x) => x !== el);
    assertEq(`1-minimal check without ${el}`, without.includes("k2") && without.includes("k9"), false);
  }
}

// 2c. Triple interaction culprit among 8 elements
{
  const items = Array.from({ length: 8 }, (_, i) => `k${i}`);
  const res = await ddmin(
    items,
    async (sub) => sub.includes("k1") && sub.includes("k4") && sub.includes("k7"),
  );
  assertEq("ddmin finds 3-element interaction culprit", res.minimal, ["k1", "k4", "k7"]);
}

/* ----------------------------------- 3. bisectProfileKnobs mock harness */

// 3a. Single breaking knob hidden among 10 changed knobs
{
  const steps: number[] = [];
  const evaluate: ProfileEvaluator = async (p) =>
    makeReport(p.name, p.appliesResourceCsp ? [] : ["resource-csp-effective"]);

  const res = await bisectProfileKnobs({
    baseline: spec,
    target: customTarget,
    evaluate,
    onStep: (s) => steps.push(s.step),
  });
  assertEq("bisectProfileKnobs status is minimized", res.status, "minimized");
  assertEq("bisectProfileKnobs identifies diverged check", res.divergedChecks, ["resource-csp-effective"]);
  assertEq("bisectProfileKnobs minimizes 10 knobs down to appliesResourceCsp", res.minimalKnobs.map((k) => k.id), [
    "appliesResourceCsp",
  ]);
  assertOk("bisectProfileKnobs invoked onStep callback", steps.length > 0);
  assertOk("bisectProfileKnobs used far fewer evals than brute force", res.evaluations < 12, `evals=${res.evaluations}`);
}

// 3b. Two-knob interaction failure: fails ONLY when popupsAllowed=true AND sandbox lacks allow-popups
{
  const brokenPopupProfile: ProfileDescriptor = {
    ...spec,
    name: "broken-popups-multi",
    sandboxTokens: ["allow-scripts", "allow-same-origin"], // removed allow-forms (no allow-popups)
    csp: { ...spec.csp, objectSrc: "'none'" },
    popupsAllowed: true,
    honoursUiDomain: false,
    maxConcurrentInstances: 1,
  };
  // Suppose the failure requires BOTH popupsAllowed=true AND csp.objectSrc="'none'" (synthetic 2-knob interaction)
  const evaluate: ProfileEvaluator = async (p) => {
    const fails = p.popupsAllowed && p.csp.objectSrc === "'none'";
    return makeReport(p.name, fails ? ["external-navigation"] : []);
  };

  const res = await bisectProfileKnobs({
    baseline: spec,
    target: brokenPopupProfile,
    evaluate,
  });
  assertEq("bisectProfileKnobs finds 2-knob interaction minimal set", res.minimalKnobs.map((k) => k.id), [
    "csp.objectSrc",
    "popupsAllowed",
  ]);
}

// 3c. Reusing pre-computed baselineReport/targetReport on 1-knob diff (claude-web)
{
  let evalCount = 0;
  const evaluate: ProfileEvaluator = async (p) => {
    evalCount++;
    return makeReport(p.name, p.appliesResourceCsp ? [] : ["resource-csp-effective"]);
  };
  const res = await bisectProfileKnobs({
    baseline: spec,
    target: claudeWeb,
    baselineReport: makeReport("spec", []),
    targetReport: makeReport("claude-web", ["resource-csp-effective"]),
    evaluate,
  });
  assertEq("1-knob diff with cached baseline/target needs 0 extra evaluations", evalCount, 0);
  assertEq("1-knob diff identifies appliesResourceCsp", res.minimalKnobs.map((k) => k.id), ["appliesResourceCsp"]);
}

// 3d. checkId isolation when target fails two independent checks from two different knobs
{
  const evaluate: ProfileEvaluator = async (p) => {
    const fails: CheckResult["id"][] = [];
    if (!p.redeliversToolResult) fails.push("tool-result-redelivery");
    if (!p.appliesResourceCsp) fails.push("resource-csp-effective");
    return makeReport(p.name, fails);
  };
  const both = await bisectProfileKnobs({ baseline: spec, target: customTarget, evaluate });
  assertEq("default bisection isolates both knobs for dual-check failure", both.minimalKnobs.map((k) => k.id), [
    "redeliversToolResult",
    "appliesResourceCsp",
  ]);

  const single = await bisectProfileKnobs({
    baseline: spec,
    target: customTarget,
    checkId: "tool-result-redelivery",
    evaluate,
  });
  assertEq("checkId bisection isolates only the knob for that check", single.minimalKnobs.map((k) => k.id), [
    "redeliversToolResult",
  ]);
}

// 3e. Edge cases: baseline-failed, target-passed, no-knob-diff, evaluator error
{
  const baseFail = await bisectProfileKnobs({
    baseline: spec,
    target: grok,
    evaluate: async (p) => makeReport(p.name, ["ui-ready"]),
  });
  assertEq("bisectProfileKnobs reports baseline-failed when spec fails", baseFail.status, "baseline-failed");

  const targetPass = await bisectProfileKnobs({
    baseline: spec,
    target: grok,
    evaluate: async (p) => makeReport(p.name, []),
  });
  assertEq("bisectProfileKnobs reports target-passed when nothing diverges", targetPass.status, "target-passed");

  const sameKnobs = await bisectProfileKnobs({
    baseline: spec,
    target: { ...spec, name: "spec-clone" },
    baselineReport: makeReport("spec", []),
    targetReport: makeReport("spec-clone", ["csp"]),
    evaluate: async (p) => makeReport(p.name, []),
  });
  assertEq("bisectProfileKnobs reports no-knob-diff when descriptors share all knobs", sameKnobs.status, "no-knob-diff");

  const evalErr = await bisectProfileKnobs({
    baseline: spec,
    target: customTarget,
    baselineReport: makeReport("spec", []),
    targetReport: makeReport(customTarget.name, ["csp"]),
    evaluate: async () => null,
  });
  assertEq("bisectProfileKnobs reports error when candidate evaluator returns null", evalErr.status, "error");
}

finish("bisect unit");
