import { type Judge, sequentialJudge, widerReach } from "../core/evaluate.ts";
import { type Millis, type Rollout, type RolloutEvent, sumCounts } from "../core/types.ts";
import type { Store } from "../store/store.ts";
import { markSilent } from "./devices.ts";

/** How long offers may continue after one evaluation. Three missed runs and they stop. */
export const SUPERVISION_MS = 3 * 60 * 1000;
const SWEEP_BATCH = 100;
const SWEEP_LIMIT = 5_000;

export interface Outcome {
  rolloutId?: string;
  action: "IDLE" | "HOLD" | "ADVANCE" | "WIDEN" | "COMPLETE" | "HALT" | "PAUSE" | "SUPERSEDED";
  reason: string;
  swept: number;
}

/** One evaluation: find devices that went silent, weigh the evidence, act on it. */
export async function supervise(
  store: Store,
  now: Millis,
  judge: Judge = sequentialJudge,
): Promise<Outcome> {
  const rollout = await store.currentRollout();
  if (!rollout) return { action: "IDLE", reason: "No rollout.", swept: 0 };

  const swept = await sweep(store, rollout, now);
  const about = { rolloutId: rollout.id, swept };
  if (rollout.status !== "RUNNING") {
    return { ...about, action: "IDLE", reason: `Rollout is ${rollout.status}.` };
  }

  const rows = await store.counts(rollout.id);
  const verdict = judge(rollout, rows, now);
  const supervision = superviseFrom(rollout, now);

  if (verdict.action === "HOLD") {
    await store.extendSupervision(rollout.id, supervision.supervisedUntil, supervision.sweepFrom);
    return { ...about, ...verdict };
  }

  const change = {
    ADVANCE: {
      status: "RUNNING",
      type: "ADVANCED",
      stage: rollout.stage + 1,
      reach: rollout.policy.stages[rollout.stage + 1] ?? 100,
      widened: 0,
      stageStartedAt: now,
      ...supervision,
    },
    WIDEN: {
      status: "RUNNING",
      type: "WIDENED",
      reach: widerReach(rollout) ?? rollout.reach,
      widened: rollout.widened + 1,
      stageStartedAt: now,
      ...supervision,
    },
    COMPLETE: { status: "COMPLETED", type: "COMPLETED" },
    HALT: { status: "HALTED", type: "HALTED" },
    PAUSE: { status: "PAUSED", type: "PAUSED" },
  } as const;
  const { type, ...fields } = change[verdict.action];
  const next: Rollout = {
    ...rollout,
    ...fields,
    statusReason: verdict.reason,
    revision: rollout.revision + 1,
  };
  const event: RolloutEvent = {
    rolloutId: rollout.id,
    revision: next.revision,
    at: now,
    actor: "evaluator",
    type,
    reason: verdict.reason,
    counts: sumCounts(rows),
  };
  // A person may have paused or halted it while we were thinking. Theirs stands; we look again
  // in a minute.
  if (!(await store.changeRollout(next, event))) {
    return { ...about, action: "SUPERSEDED", reason: "The rollout changed during evaluation." };
  }
  return { ...about, ...verdict };
}

/**
 * If supervision had lapsed, devices were being told to wait, so their silence proves nothing.
 * They get a full install window before we count it again.
 */
function superviseFrom(rollout: Rollout, now: Millis) {
  const lapsed = now >= rollout.supervisedUntil;
  return {
    supervisedUntil: now + SUPERVISION_MS,
    sweepFrom: lapsed ? now + rollout.policy.installWindowSeconds * 1000 : rollout.sweepFrom,
  };
}

async function sweep(store: Store, rollout: Rollout, now: Millis): Promise<number> {
  const lapsed = rollout.status === "RUNNING" && now >= rollout.supervisedUntil;
  const watching = rollout.status === "RUNNING" || rollout.status === "HALTED";
  if (!watching || lapsed || now < rollout.sweepFrom) return 0;
  let swept = 0;
  while (swept < SWEEP_LIMIT) {
    const overdue = await store.overdueAttempts(rollout.id, now, SWEEP_BATCH);
    const changed = await Promise.all(
      overdue.map((attempt) => markSilent(store, rollout, attempt, now)),
    );
    const progress = changed.filter(Boolean).length;
    // The index lags a little behind the table, so it can hand back devices we just settled.
    if (progress === 0) break;
    swept += progress;
  }
  return swept;
}
