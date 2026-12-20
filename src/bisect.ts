/**
 * Automated minimal-breaking-host-knob bisection via Zeller & Hildebrandt's
 * delta debugging algorithm (`ddmin`).
 *
 * Given a passing baseline profile (`spec`) and a failing target profile, this
 * module extracts the atomic host-knob differences between them (sandbox
 * tokens, CSP directives, popup policy, tool-result redelivery, concurrent
 * instance limit, ui.domain enforcement, resource CSP application, tool-name
 * rewrite) and finds a 1-minimal subset of knobs that reproduces the failure.
 *
 * Kept decoupled from Playwright via the `ProfileEvaluator` callback so it can
 * both drive a reused single Chromium context in production and run fast
 * deterministic unit tests without launching a browser.
 */
import { statusOf } from "./checks.js";
import type { ProfileDescriptor } from "./profiles/index.js";
import type { CheckReport, CheckResult } from "./types.js";

export interface HostKnobChange {
  id: string;
  label: string;
  baselineValue: unknown;
  targetValue: unknown;
  apply: (profile: ProfileDescriptor) => ProfileDescriptor;
}

export interface HostKnobSummary {
  id: string;
  label: string;
  baselineValue: unknown;
  targetValue: unknown;
}

export interface DdminTraceEntry {
  keys: string[];
  reproduced: boolean;
  cached: boolean;
}

export interface DdminResult<T> {
  minimal: T[];
  evaluations: number;
  cacheHits: number;
  trace: DdminTraceEntry[];
}

export type ProfileEvaluator = (profile: ProfileDescriptor) => Promise<CheckReport | null>;

export interface BisectStepInfo {
  step: number;
  knobIds: string[];
  reproduced: boolean;
  failedChecks: CheckResult["id"][];
}

export interface BisectProfileOptions {
  baseline: ProfileDescriptor;
  target: ProfileDescriptor;
  evaluate: ProfileEvaluator;
  /** Reuse an already-computed baseline report instead of re-evaluating spec. */
  baselineReport?: CheckReport;
  /** Reuse an already-computed target report instead of re-evaluating target. */
  targetReport?: CheckReport;
  /** Restrict bisection to a single failing check id instead of all diverged checks. */
  checkId?: CheckResult["id"];
  onStep?: (info: BisectStepInfo) => void;
}

export interface ProfileBisectionResult {
  baselineName: string;
  targetName: string;
  status: "minimized" | "baseline-failed" | "target-passed" | "no-knob-diff" | "error";
  divergedChecks: CheckResult["id"][];
  totalKnobs: number;
  candidateKnobs: HostKnobSummary[];
  minimalKnobs: HostKnobSummary[];
  evaluations: number;
  cacheHits: number;
  summary: string;
}

function cloneProfile(p: ProfileDescriptor): ProfileDescriptor {
  return {
    ...p,
    sandboxTokens: [...p.sandboxTokens],
    csp: { ...p.csp },
    sources: [...p.sources],
  };
}

function summarizeKnob(k: HostKnobChange): HostKnobSummary {
  return {
    id: k.id,
    label: k.label,
    baselineValue: k.baselineValue,
    targetValue: k.targetValue,
  };
}

/**
 * Extract the ordered list of atomic host-knob differences from `baseline` to
 * `target`. Applying all returned changes to `baseline` produces a descriptor
 * with the same runtime behavior as `target`.
 */
export function diffProfileKnobs(
  baseline: ProfileDescriptor,
  target: ProfileDescriptor,
): HostKnobChange[] {
  const changes: HostKnobChange[] = [];

  // 1. Sandbox token removals and additions
  const baseTokens = new Set(baseline.sandboxTokens);
  const targetTokens = new Set(target.sandboxTokens);
  for (const tok of baseline.sandboxTokens) {
    if (!targetTokens.has(tok)) {
      changes.push({
        id: `sandboxTokens:-${tok}`,
        label: `remove sandbox token "${tok}"`,
        baselineValue: true,
        targetValue: false,
        apply: (p) => ({ ...p, sandboxTokens: p.sandboxTokens.filter((t) => t !== tok) }),
      });
    }
  }
  for (const tok of target.sandboxTokens) {
    if (!baseTokens.has(tok)) {
      changes.push({
        id: `sandboxTokens:+${tok}`,
        label: `add sandbox token "${tok}"`,
        baselineValue: false,
        targetValue: true,
        apply: (p) =>
          p.sandboxTokens.includes(tok) ? p : { ...p, sandboxTokens: [...p.sandboxTokens, tok] },
      });
    }
  }

  // 2. CSP base directives
  const cspKeys = ["frameAncestors", "scriptSrc", "defaultSrc", "objectSrc"] as const;
  for (const key of cspKeys) {
    if (baseline.csp[key] !== target.csp[key]) {
      const targetVal = target.csp[key];
      changes.push({
        id: `csp.${key}`,
        label: `csp.${key}=${JSON.stringify(targetVal)}`,
        baselineValue: baseline.csp[key],
        targetValue: targetVal,
        apply: (p) => ({ ...p, csp: { ...p.csp, [key]: targetVal } }),
      });
    }
  }

  // 3. Scalar host knobs
  const scalarKnobs: Array<{
    key:
      | "popupsAllowed"
      | "redeliversToolResult"
      | "maxConcurrentInstances"
      | "honoursUiDomain"
      | "appliesResourceCsp";
  }> = [
    { key: "popupsAllowed" },
    { key: "redeliversToolResult" },
    { key: "maxConcurrentInstances" },
    { key: "honoursUiDomain" },
    { key: "appliesResourceCsp" },
  ];
  for (const { key } of scalarKnobs) {
    if (baseline[key] !== target[key]) {
      const targetVal = target[key];
      changes.push({
        id: key,
        label: `${key}=${JSON.stringify(targetVal)}`,
        baselineValue: baseline[key],
        targetValue: targetVal,
        apply: (p) => ({ ...p, [key]: targetVal }),
      });
    }
  }

  // 4. Optional toolNameRewrite (normalize absent and null)
  const baseRewrite = baseline.toolNameRewrite ?? null;
  const targetRewrite = target.toolNameRewrite ?? null;
  if (baseRewrite !== targetRewrite) {
    changes.push({
      id: "toolNameRewrite",
      label: `toolNameRewrite=${JSON.stringify(targetRewrite)}`,
      baselineValue: baseRewrite,
      targetValue: targetRewrite,
      apply: (p) => ({ ...p, toolNameRewrite: targetRewrite }),
    });
  }

  return changes;
}

/**
 * Produce a synthetic ProfileDescriptor by applying a subset of knob changes to
 * a deep clone of `baseline`.
 */
export function applyKnobChanges(
  baseline: ProfileDescriptor,
  changes: readonly HostKnobChange[],
  name?: string,
): ProfileDescriptor {
  let current = cloneProfile(baseline);
  for (const change of changes) {
    current = change.apply(current);
  }
  if (name !== undefined) current.name = name;
  return current;
}

/**
 * Partition `items` into `n` contiguous non-empty slices as evenly as possible.
 */
function partition<T>(items: readonly T[], n: number): T[][] {
  const parts: T[][] = [];
  const baseSize = Math.floor(items.length / n);
  const remainder = items.length % n;
  let offset = 0;
  for (let i = 0; i < n; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    if (size > 0) {
      parts.push(items.slice(offset, offset + size));
      offset += size;
    }
  }
  return parts;
}

/**
 * Generic async Zeller & Hildebrandt delta debugging (`ddmin`).
 *
 * Precondition: `test(items)` is true (reproduces failure) and `test([])` is
 * false (baseline passes). Returns a 1-minimal subset `minimal` such that
 * `test(minimal) === true` and removing any single element makes `test` false.
 */
export async function ddmin<T>(
  items: readonly T[],
  test: (subset: readonly T[]) => Promise<boolean>,
  keyOf: (item: T) => string = (item) => String(item),
): Promise<DdminResult<T>> {
  const cache = new Map<string, boolean>();
  const trace: DdminTraceEntry[] = [];
  let evaluations = 0;
  let cacheHits = 0;

  const evalSubset = async (subset: readonly T[]): Promise<boolean> => {
    const keys = subset.map(keyOf).sort();
    const cacheKey = JSON.stringify(keys);
    const existing = cache.get(cacheKey);
    if (existing !== undefined) {
      cacheHits++;
      trace.push({ keys, reproduced: existing, cached: true });
      return existing;
    }
    evaluations++;
    const reproduced = await test(subset);
    cache.set(cacheKey, reproduced);
    trace.push({ keys, reproduced, cached: false });
    return reproduced;
  };

  let current = [...items];
  let n = 2;

  while (current.length >= 2) {
    const deltas = partition(current, n);
    let reduced = false;

    // Phase 1: check each subset delta_i
    for (const delta of deltas) {
      if (await evalSubset(delta)) {
        current = delta;
        n = 2;
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // Phase 2: check each complement (current \ delta_i).
    // When n === 2, complements are identical to the other delta already tested.
    if (deltas.length > 2) {
      for (let i = 0; i < deltas.length; i++) {
        const complement = deltas.flatMap((d, idx) => (idx === i ? [] : d));
        if (complement.length > 0 && (await evalSubset(complement))) {
          current = complement;
          n = Math.max(n - 1, 2);
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
    }

    // Phase 3: increase granularity until single-element subsets are tested
    if (n < current.length) {
      n = Math.min(current.length, n * 2);
    } else {
      break;
    }
  }

  return { minimal: current, evaluations, cacheHits, trace };
}

function failedCheckIds(report: CheckReport): CheckResult["id"][] {
  return report.checks.filter((c) => statusOf(c) === "fail").map((c) => c.id);
}

/**
 * Bisect the host-knob differences between `baseline` (typically `spec`) and
 * `target` using `ddmin` to identify the 1-minimal knob subset responsible for
 * the target profile's failing check(s).
 */
export async function bisectProfileKnobs(
  opts: BisectProfileOptions,
): Promise<ProfileBisectionResult> {
  const { baseline, target, evaluate, checkId, onStep } = opts;
  const changes = diffProfileKnobs(baseline, target);
  const candidateKnobs = changes.map(summarizeKnob);

  let stepCount = 0;
  let extraEvaluations = 0;

  const evalReport = async (
    profile: ProfileDescriptor,
    knobIds: string[],
    targetFails?: CheckResult["id"][],
  ): Promise<CheckReport | null> => {
    extraEvaluations++;
    stepCount++;
    const report = await evaluate(profile);
    if (report && targetFails) {
      const failed = failedCheckIds(report);
      const reproduced = targetFails.every((id) => failed.includes(id));
      onStep?.({ step: stepCount, knobIds, reproduced, failedChecks: failed });
    }
    return report;
  };

  const baselineReport = opts.baselineReport ?? (await evalReport(baseline, []));
  if (!baselineReport) {
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "error",
      divergedChecks: [],
      totalKnobs: changes.length,
      candidateKnobs,
      minimalKnobs: [],
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary: `bisection aborted: baseline profile "${baseline.name}" could not be evaluated`,
    };
  }

  const baseFails = new Set(failedCheckIds(baselineReport));
  if (checkId ? baseFails.has(checkId) : baseFails.size > 0) {
    const names = checkId ? [checkId] : [...baseFails];
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "baseline-failed",
      divergedChecks: [],
      totalKnobs: changes.length,
      candidateKnobs,
      minimalKnobs: [],
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary:
        `baseline profile "${baseline.name}" already fails (${names.join(", ")}); ` +
        "cannot attribute failure to host-knob divergence",
    };
  }

  const targetReport = opts.targetReport ?? (await evalReport(target, changes.map((c) => c.id)));
  if (!targetReport) {
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "error",
      divergedChecks: [],
      totalKnobs: changes.length,
      candidateKnobs,
      minimalKnobs: [],
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary: `bisection aborted: target profile "${target.name}" could not be evaluated`,
    };
  }

  const targetFails = failedCheckIds(targetReport).filter((id) =>
    checkId ? id === checkId : !baseFails.has(id),
  );
  if (targetFails.length === 0) {
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "target-passed",
      divergedChecks: [],
      totalKnobs: changes.length,
      candidateKnobs,
      minimalKnobs: [],
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary: checkId
        ? `target profile "${target.name}" does not fail check "${checkId}"; nothing to bisect`
        : `target profile "${target.name}" has no failing checks diverging from "${baseline.name}"`,
    };
  }

  if (changes.length === 0) {
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "no-knob-diff",
      divergedChecks: targetFails,
      totalKnobs: 0,
      candidateKnobs: [],
      minimalKnobs: [],
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary:
        `profile "${target.name}" fails ${targetFails.join(", ")} but has no knob differences from "${baseline.name}"`,
    };
  }

  // Single differing knob is already 1-minimal because baseline passed and target failed.
  if (changes.length === 1) {
    const minimalKnobs = [summarizeKnob(changes[0])];
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "minimized",
      divergedChecks: targetFails,
      totalKnobs: 1,
      candidateKnobs,
      minimalKnobs,
      evaluations: extraEvaluations,
      cacheHits: 0,
      summary:
        `minimal breaking knob set for ${target.name} (${targetFails.join(", ")}): ` +
        `${minimalKnobs.map((k) => k.label).join(", ")} (1/1 knob, ${extraEvaluations} extra eval(s))`,
    };
  }

  let aborted = false;
  const dd = await ddmin<HostKnobChange>(
    changes,
    async (subset) => {
      if (aborted) return false;
      const knobIds = subset.map((k) => k.id);
      const syntheticName = `${target.name}[${knobIds.join("+")}]`;
      const candidate = applyKnobChanges(baseline, subset, syntheticName);
      stepCount++;
      const report = await evaluate(candidate);
      if (!report) {
        aborted = true;
        return false;
      }
      const failed = failedCheckIds(report);
      const reproduced = targetFails.every((id) => failed.includes(id));
      onStep?.({ step: stepCount, knobIds, reproduced, failedChecks: failed });
      return reproduced;
    },
    (k) => k.id,
  );

  if (aborted) {
    return {
      baselineName: baseline.name,
      targetName: target.name,
      status: "error",
      divergedChecks: targetFails,
      totalKnobs: changes.length,
      candidateKnobs,
      minimalKnobs: [],
      evaluations: extraEvaluations + dd.evaluations,
      cacheHits: dd.cacheHits,
      summary: `bisection aborted: an intermediate candidate failed to evaluate`,
    };
  }

  const minimalKnobs = dd.minimal.map(summarizeKnob);
  const totalEvals = extraEvaluations + dd.evaluations;
  return {
    baselineName: baseline.name,
    targetName: target.name,
    status: "minimized",
    divergedChecks: targetFails,
    totalKnobs: changes.length,
    candidateKnobs,
    minimalKnobs,
    evaluations: totalEvals,
    cacheHits: dd.cacheHits,
    summary:
      `minimal breaking knob set for ${target.name} (${targetFails.join(", ")}): ` +
      `${minimalKnobs.map((k) => k.label).join(", ")} ` +
      `(${minimalKnobs.length}/${changes.length} knob(s), ${totalEvals} eval(s), ${dd.cacheHits} cache hit(s))`,
  };
}
