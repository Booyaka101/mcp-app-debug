/**
 * Shared unit-test assertion runner used by test/cassette-unit.ts and
 * test/bisect-unit.ts.
 */
export interface UnitRunner {
  assertEq(name: string, actual: unknown, expected: unknown): void;
  assertOk(name: string, cond: boolean, detail?: string): void;
  assertRejects(
    name: string,
    fn: () => Promise<unknown>,
    check: (err: unknown) => boolean,
  ): Promise<void>;
  finish(label: string): never;
}

export function createUnitRunner(): UnitRunner {
  let failures = 0;
  return {
    assertEq(name, actual, expected) {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`FAIL unit: ${name}`);
        console.error(`   - expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
      } else {
        console.log(`ok   unit: ${name}`);
      }
    },
    assertOk(name, cond, detail) {
      if (!cond) {
        failures++;
        console.error(`FAIL unit: ${name}${detail ? ` (${detail})` : ""}`);
      } else {
        console.log(`ok   unit: ${name}`);
      }
    },
    async assertRejects(name, fn, check) {
      try {
        await fn();
        failures++;
        console.error(`FAIL unit: ${name} (resolved instead of rejecting)`);
      } catch (err) {
        if (check(err)) {
          console.log(`ok   unit: ${name}`);
        } else {
          failures++;
          console.error(`FAIL unit: ${name} (unexpected error: ${err})`);
        }
      }
    },
    finish(label) {
      console.log(
        failures ? `\n${failures} ${label} assertion(s) FAILED` : `\nall ${label} assertions behaved as expected`,
      );
      process.exit(failures ? 1 : 0);
    },
  };
}
