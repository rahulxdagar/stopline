import { type Judge, sequentialJudge } from "../src/core/evaluate.ts";
import { failuresIn } from "../src/core/evidence.ts";
import { defaultPolicy } from "../src/core/policy.ts";
import { type Policy, type Rollout, sumCounts } from "../src/core/types.ts";

const seconds = (rollout: Rollout, now: number) => (now - rollout.stageStartedAt) / 1000;

/** Moves on when the time is up, whatever happened. */
const byTheClock: Judge = (rollout, _rows, now) => {
  if (seconds(rollout, now) < rollout.policy.minStageSeconds) {
    return { action: "HOLD", reason: "Waiting" };
  }
  const last = rollout.stage === rollout.policy.stages.length - 1;
  return { action: last ? "COMPLETE" : "ADVANCE", reason: "Time is up" };
};

/** What most teams would write first: stop when the failure rate so far passes a limit. */
const limit =
  (maxRate: number, minAnswers = 20): Judge =>
  (rollout, rows, now) => {
    const counts = sumCounts(rows.filter((row) => row.stage === rollout.stage));
    const failed = failuresIn(counts);
    const answers = failed + counts.HEALTHY;
    if (answers >= minAnswers && failed / answers > maxRate) {
      return { action: "HALT", reason: `${failed} of ${answers} failed` };
    }
    if (answers < minAnswers) return { action: "HOLD", reason: "Waiting for answers" };
    return byTheClock(rollout, rows, now);
  };

/** A more patient version: let the stage finish, then look at the failure rate once. */
const limitAtEnd =
  (maxRate: number): Judge =>
  (rollout, rows, now) => {
    if (seconds(rollout, now) < rollout.policy.minStageSeconds) {
      return { action: "HOLD", reason: "Waiting" };
    }
    return limit(maxRate)(rollout, rows, now);
  };

export interface Rule {
  name: string;
  judge: Judge;
  policy: Policy;
}

export const RULES: Rule[] = [
  { name: "All at once", judge: byTheClock, policy: { ...defaultPolicy, stages: [100] } },
  { name: "Stages by the clock", judge: byTheClock, policy: defaultPolicy },
  { name: "5% limit", judge: limit(0.05), policy: defaultPolicy },
  { name: "10% limit", judge: limit(0.1), policy: defaultPolicy },
  { name: "5% limit, end of stage", judge: limitAtEnd(0.05), policy: defaultPolicy },
  { name: "10% limit, end of stage", judge: limitAtEnd(0.1), policy: defaultPolicy },
  { name: "StopLine", judge: sequentialJudge, policy: defaultPolicy },
];
