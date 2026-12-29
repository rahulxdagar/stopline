import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Observation, observe } from "../../src/core/attempt.ts";
import { bucketOf, isWithinReach } from "../../src/core/cohort.ts";
import { sequentialJudge } from "../../src/core/evaluate.ts";
import { devicesNeededToPass } from "../../src/core/evidence.ts";
import { defaultPolicy, policyProblems } from "../../src/core/policy.ts";
import type { Attempt, Rollout } from "../../src/core/types.ts";
import { attemptFor, minutes, plan, row, seconds, T0 } from "../support/fixtures.ts";

const rollout: Rollout = {
  ...plan("r-1"),
  status: "RUNNING",
  stage: 0,
  reach: 5,
  widened: 0,
  stageStartedAt: T0,
  createdAt: T0,
  createdBy: "tester",
  statusReason: "",
  revision: 1,
  supervisedUntil: T0 + minutes(3),
  sweepFrom: T0,
};
const later = T0 + minutes(45);

describe("which devices go first", () => {
  it("reaches the right share, and never drops a device as it grows", () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => `d-${i}`);
    let before = new Set<string>();
    for (const reach of [5, 25, 100]) {
      const now = new Set(ids.filter((id) => isWithinReach("r-1", id, reach)));
      expect(now.size / ids.length).toBeCloseTo(reach / 100, 1);
      expect(before.isSubsetOf(now)).toBe(true);
      before = now;
    }
    expect(before.size).toBe(ids.length);
  });

  it("picks different test devices for each rollout", () => {
    const first = Array.from({ length: 50 }, (_, i) => bucketOf("r-1", `d-${i}`));
    const second = Array.from({ length: 50 }, (_, i) => bucketOf("r-2", `d-${i}`));
    expect(first).not.toEqual(second);
  });
});

describe("policy", () => {
  it("accepts the default for 2,000 devices", () => {
    expect(policyProblems(defaultPolicy, 2000)).toEqual([]);
  });

  it("refuses a first stage too small to prove anything", () => {
    const problems = policyProblems({ ...defaultPolicy, stages: [1, 100] }, 2000);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`at least ${devicesNeededToPass(defaultPolicy)}`);
  });

  it("refuses stages that shrink or stop short of the whole fleet", () => {
    expect(policyProblems({ ...defaultPolicy, stages: [25, 5, 100] }, 2000)).not.toEqual([]);
    expect(policyProblems({ ...defaultPolicy, stages: [5, 50] }, 2000)).not.toEqual([]);
  });
});

describe("the judge", () => {
  it("holds with no evidence", () => {
    expect(sequentialJudge(rollout, [], later).action).toBe("HOLD");
  });

  it("advances after a healthy stage", () => {
    const rows = [row({ HEALTHY: 98, FAILED: 1, SILENT: 1 })];
    expect(sequentialJudge(rollout, rows, later).action).toBe("ADVANCE");
  });

  it("does not advance before the minimum stage time", () => {
    const rows = [row({ HEALTHY: 100 })];
    expect(sequentialJudge(rollout, rows, T0 + minutes(20)).action).toBe("HOLD");
  });

  it("halts when many devices report failures", () => {
    const rows = [row({ HEALTHY: 40, FAILED: 30, OFFERED: 30 })];
    expect(sequentialJudge(rollout, rows, T0 + minutes(2)).action).toBe("HALT");
  });

  it("halts on silence alone, because a crashed device cannot report", () => {
    const verdict = sequentialJudge(rollout, [row({ HEALTHY: 60, SILENT: 40 })], later);
    expect(verdict).toMatchObject({ action: "HALT" });
    expect(verdict.reason).toContain("40 went silent");
  });

  it("does not halt because a few failures arrive before the successes", () => {
    const rows = [row({ FAILED: 4, INSTALLED: 96 })];
    expect(sequentialJudge(rollout, rows, T0 + minutes(2)).action).toBe("HOLD");
  });

  it("does not advance while silent devices could still tip the balance", () => {
    const rows = [row({ HEALTHY: 60, INSTALLED: 40 })];
    expect(sequentialJudge(rollout, rows, later).action).toBe("HOLD");
  });

  it("finds a fault that only hits one model", () => {
    const rows = [
      row({ model: "press", HEALTHY: 300, FAILED: 5 }),
      row({ model: "robot", HEALTHY: 300, FAILED: 6 }),
      row({ model: "sensor", HEALTHY: 20, FAILED: 14 }),
    ];
    const verdict = sequentialJudge(rollout, rows, later);
    expect(verdict.action).toBe("HALT");
    expect(verdict.reason).toContain("model sensor");
  });

  it("tries a few more devices when the first group leaves it unsure", () => {
    const rows = [row({ HEALTHY: 95, FAILED: 6 })];
    expect(sequentialJudge(rollout, rows, later).action).toBe("WIDEN");
    // Not while answers are still coming in: those may settle it.
    const waiting = [row({ HEALTHY: 60, FAILED: 4, INSTALLED: 30 })];
    expect(sequentialJudge(rollout, waiting, later).action).toBe("HOLD");
  });

  it("names the worst-hit model even when the whole fleet is over the line", () => {
    const rows = [
      row({ model: "press", HEALTHY: 40, FAILED: 1 }),
      row({ model: "sensor", HEALTHY: 1, SILENT: 12 }),
    ];
    expect(sequentialJudge(rollout, rows, later).reason).toContain("12 of 13");
  });

  it("asks a person when more devices did not help either", () => {
    const widest = { ...rollout, widened: 3, reach: 20 };
    const rows = [row({ HEALTHY: 370, FAILED: 20 })];
    expect(sequentialJudge(widest, rows, T0 + minutes(359)).action).toBe("HOLD");
    expect(sequentialJudge(widest, rows, T0 + minutes(361)).action).toBe("PAUSE");
  });

  it("completes the last stage only once most of the fleet has answered", () => {
    const last = { ...rollout, stage: 2 };
    const rows = (healthy: number) => [row({ stage: 2, HEALTHY: healthy, FAILED: 10 })];
    expect(sequentialJudge(last, rows(700), later).action).toBe("HOLD");
    expect(sequentialJudge(last, rows(1400), later).action).toBe("COMPLETE");
  });

  it("never gets less worried when another device fails", () => {
    const rank = { ADVANCE: 0, COMPLETE: 0, HOLD: 1, WIDEN: 1, PAUSE: 1, HALT: 2 };
    const n = fc.nat({ max: 300 });
    fc.assert(
      fc.property(n, n, n, (HEALTHY, FAILED, INSTALLED) => {
        const judge = (failed: number) =>
          rank[
            sequentialJudge(rollout, [row({ HEALTHY, FAILED: failed, INSTALLED })], later).action
          ];
        // One more device in total, and it failed.
        expect(judge(FAILED + 1)).toBeGreaterThanOrEqual(judge(FAILED));
      }),
    );
  });
});

describe("one device's progress", () => {
  const offered = attemptFor(rollout);
  const apply = (start: Attempt, seen: Observation[]) =>
    seen.reduce((attempt, o) => observe(rollout, attempt, o) ?? attempt, start);
  const onNew = (at: number, healthy = true): Observation => ({
    kind: "CHECK_IN",
    at,
    version: "1.1.0",
    healthy,
  });

  it("is healthy only after running the new version for the whole soak", () => {
    const installed = apply(offered, [{ kind: "INSTALLED", at: T0 + seconds(60) }]);
    expect(apply(installed, [onNew(T0 + minutes(5))]).state).toBe("INSTALLED");
    const healthy = apply(installed, [onNew(T0 + minutes(12))]);
    expect(healthy.state).toBe("HEALTHY");
  });

  it("is still watched after passing, so a late crash is noticed", () => {
    const healthy = apply(offered, [
      { kind: "INSTALLED", at: T0 + minutes(1) },
      onNew(T0 + minutes(12)),
    ]);
    // An early check-in changes nothing and costs no write; a later one renews the watch.
    expect(observe(rollout, healthy, onNew(T0 + minutes(17)))).toBeNull();
    const renewed = apply(healthy, [onNew(T0 + minutes(30))]);
    expect(observe(rollout, renewed, { kind: "TIME_PASSED", at: T0 + minutes(59) })).toBeNull();
    const quiet = apply(renewed, [{ kind: "TIME_PASSED", at: T0 + minutes(60) }]);
    expect(quiet).toMatchObject({ state: "SILENT", reason: "Was healthy, then went quiet" });
  });

  it("copes with a check-in overtaking its own install report", () => {
    const early = apply(offered, [onNew(T0 + seconds(30))]);
    expect(early.state).toBe("INSTALLED");
    expect(observe(rollout, early, { kind: "INSTALLED", at: T0 + seconds(20) })).toBeNull();
  });

  it("goes silent after its deadline, not before", () => {
    expect(observe(rollout, offered, { kind: "TIME_PASSED", at: T0 + minutes(14) })).toBeNull();
    expect(apply(offered, [{ kind: "TIME_PASSED", at: T0 + minutes(15) }]).state).toBe("SILENT");
  });

  it("forgives a silent device that comes back and stays up", () => {
    const silent = apply(offered, [{ kind: "TIME_PASSED", at: T0 + minutes(15) }]);
    const back = apply(silent, [onNew(T0 + minutes(40)), onNew(T0 + minutes(51))]);
    expect(back.state).toBe("HEALTHY");
  });

  it("treats falling back to the old version as a failure", () => {
    const fellBack: Observation = {
      kind: "CHECK_IN",
      at: T0 + minutes(6),
      version: "1.0.0",
      healthy: true,
    };
    const seen: Observation[] = [{ kind: "INSTALLED", at: T0 + seconds(60) }, fellBack];
    expect(apply(offered, seen).state).toBe("FAILED");
  });

  it("ends the same however reports are repeated or reordered, once one says FAILED", () => {
    const base: Observation[] = [
      { kind: "INSTALLED", at: T0 + minutes(1) },
      onNew(T0 + minutes(12)),
      { kind: "TIME_PASSED", at: T0 + minutes(30) },
      { kind: "FAILED", at: T0 + minutes(2), reason: "disk full" },
    ];
    const order = fc
      .array(fc.constantFrom(...base), { maxLength: 8 })
      .chain((extra) => fc.shuffledSubarray([...base, ...extra], { minLength: 4 }))
      .filter((seen) => seen.some((o) => o.kind === "FAILED"));
    fc.assert(
      fc.property(order, (seen) => {
        expect(apply(offered, seen).state).toBe("FAILED");
      }),
    );
  });
});
