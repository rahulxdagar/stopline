import { stageSize } from "./cohort.ts";
import {
  failuresIn,
  haltLine,
  haltScore,
  passLine,
  passScore,
  pendingIn,
  weights,
} from "./evidence.ts";
import { type CountRow, type Millis, type Rollout, type StateCounts, sumCounts } from "./types.ts";

export type Verdict =
  | { action: "HOLD"; reason: string }
  | { action: "ADVANCE"; reason: string }
  | { action: "WIDEN"; reason: string }
  | { action: "COMPLETE"; reason: string }
  | { action: "HALT"; reason: string }
  | { action: "PAUSE"; reason: string };

/** Decides what a running rollout should do next. Pluggable so experiments can compare rules. */
export type Judge = (rollout: Rollout, rows: readonly CountRow[], now: Millis) => Verdict;

const sizeOf = (c: StateCounts): number => failuresIn(c) + c.HEALTHY + pendingIn(c);
const shareIn = ({ counts }: { counts: StateCounts }): number =>
  failuresIn(counts) / sizeOf(counts);
const settledIn = (c: StateCounts): number => failuresIn(c) + c.HEALTHY;
const FINAL_STAGE_SETTLED = 0.9;
/** After this many extra helpings without an answer, more devices are not the answer. */
export const MAX_WIDENINGS = 3;
const NEARLY_ALL_SETTLED = 0.95;

/** One more helping, the size of the first stage, but never as much as the next stage allows. */
export function widerReach(rollout: Rollout): number | null {
  const { stages } = rollout.policy;
  const next = stages[rollout.stage + 1];
  if (next === undefined || rollout.widened >= MAX_WIDENINGS) return null;
  const reach = rollout.reach + (stages[0] ?? 0);
  return reach < next ? reach : null;
}

export const sequentialJudge: Judge = (rollout, rows, now) => {
  const { policy, stage } = rollout;
  const w = weights(policy);
  const everyone = sumCounts(rows);
  const current = sumCounts(rows.filter((row) => row.stage === stage));

  // A fault can hide in an average: 80% failures on one model in ten is only 8% overall. So the
  // fleet, the current stage and every model are each tested, and share the false halt risk.
  const groups: { name: string; counts: StateCounts }[] = [
    { name: "the fleet", counts: everyone },
    { name: `stage ${stage + 1}`, counts: current },
    ...rollout.models.map((model) => ({
      name: `model ${model}`,
      counts: sumCounts(rows.filter((row) => row.model === model)),
    })),
  ];
  const line = haltLine(policy, groups.length);
  const overLine = groups.filter((group) => haltScore(w, group.counts) >= line);
  if (overLine.length > 0) {
    // Any of them is reason enough. Name the worst hit, because that is where to start looking.
    const { name, counts } = overLine.reduce((a, b) => (shareIn(b) > shareIn(a) ? b : a));
    return {
      action: "HALT",
      reason:
        `${failuresIn(counts)} of ${sizeOf(counts)} devices failed in ${name} ` +
        `(${counts.FAILED} reported a failure, ${counts.SILENT} went silent). ` +
        "That is too many to be normal.",
    };
  }

  const elapsed = (now - rollout.stageStartedAt) / 1000;
  const passes = passScore(w, current) <= passLine(policy);
  const lastStage = stage === policy.stages.length - 1;
  const settled = settledIn(current) / stageSize(policy.stages, stage, rollout.fleetSize);

  if (passes && elapsed >= policy.minStageSeconds) {
    const reason =
      `${current.HEALTHY} healthy, ${failuresIn(current)} failed in stage ${stage + 1}. ` +
      "That is in line with a good update.";
    if (!lastStage) return { action: "ADVANCE", reason };
    if (settled >= FINAL_STAGE_SETTLED || elapsed >= policy.maxStageSeconds) {
      return { action: "COMPLETE", reason };
    }
  }
  // Everyone has answered and it is still not clear. Waiting will not help; a few more devices will.
  const answered = settledIn(current) / Math.max(1, settledIn(current) + pendingIn(current));
  if (!passes && elapsed >= policy.minStageSeconds && answered >= NEARLY_ALL_SETTLED) {
    const reach = widerReach(rollout);
    if (reach !== null) {
      return {
        action: "WIDEN",
        reason:
          `${current.HEALTHY} healthy, ${failuresIn(current)} failed: too few to be sure. ` +
          `Trying a few more devices, up to ${reach}% of the fleet.`,
      };
    }
  }
  if (!passes && elapsed >= policy.maxStageSeconds) {
    return {
      action: "PAUSE",
      reason:
        `No clear answer after ${Math.round(policy.maxStageSeconds / 3600)} hours: ` +
        `${current.HEALTHY} healthy, ${failuresIn(current)} failed, ` +
        `${pendingIn(current)} still out. A person needs to look.`,
    };
  }
  return { action: "HOLD", reason: "Still collecting evidence." };
};
