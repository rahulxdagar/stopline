import { newAttempt, type Observation, observe } from "../core/attempt.ts";
import { stageOf } from "../core/cohort.ts";
import type { Attempt, Millis, Rollout } from "../core/types.ts";
import type { Store } from "../store/store.ts";

export interface CheckIn {
  deviceId: string;
  model: string;
  version: string;
  healthy: boolean;
}

export interface Report {
  rolloutId: string;
  deviceId: string;
  outcome: "INSTALLED" | "FAILED";
  reason?: string | undefined;
  /** When our API received it. Device clocks are not trusted. */
  receivedAt: Millis;
}

export type Instruction =
  | { action: "NONE" }
  | { action: "INSTALL"; rolloutId: string; version: string }
  | { action: "ROLL_BACK"; rolloutId: string; version: string };

const NONE: Instruction = { action: "NONE" };
const MAX_TRIES = 5;

/**
 * New offers need a running rollout that something is actually watching. If the evaluator dies,
 * `supervisedUntil` stops moving and offers dry up within minutes.
 */
const mayOffer = (rollout: Rollout, now: Millis): boolean =>
  rollout.status === "COMPLETED" || (rollout.status === "RUNNING" && now < rollout.supervisedUntil);

export async function checkIn(store: Store, device: CheckIn, now: Millis): Promise<Instruction> {
  const rollout = await store.currentRollout();
  if (!rollout) return NONE;
  const install: Instruction = {
    action: "INSTALL",
    rolloutId: rollout.id,
    version: rollout.toVersion,
  };
  const rollBack: Instruction = {
    action: "ROLL_BACK",
    rolloutId: rollout.id,
    version: rollout.fromVersion,
  };
  const attempt = await store.getAttempt(rollout.id, device.deviceId);

  if (!attempt) {
    if (rollout.status === "HALTED" && device.version === rollout.toVersion) return rollBack;
    const stage = stageOf(rollout.id, device.deviceId, rollout.policy.stages);
    const eligible =
      mayOffer(rollout, now) &&
      stage <= rollout.stage &&
      device.version === rollout.fromVersion &&
      device.healthy;
    if (!eligible) return NONE;
    await store.createAttempt(
      newAttempt(rollout, { id: device.deviceId, model: device.model, stage }, now),
    );
    // If that returned false, the same device asked twice at once. Same answer either way.
    return install;
  }

  if (rollout.status === "HALTED") {
    if (device.version === rollout.toVersion) return rollBack;
    await update(store, attempt, confirmRolledBack);
    return NONE;
  }

  const latest = await update(store, attempt, (a) =>
    observe(rollout, a, {
      kind: "CHECK_IN",
      at: now,
      version: device.version,
      healthy: device.healthy,
    }),
  );
  if (latest.state === "FAILED") {
    return device.version === rollout.toVersion ? rollBack : NONE;
  }
  // Still on the old version: it may never have received our first answer.
  return device.version === rollout.fromVersion && mayOffer(rollout, now) ? install : NONE;
}

/** Applies a queued report. Safe to call any number of times, in any order. */
export async function applyReport(store: Store, report: Report): Promise<void> {
  const [rollout, attempt] = await Promise.all([
    store.getRollout(report.rolloutId),
    store.getAttempt(report.rolloutId, report.deviceId),
  ]);
  if (!rollout || !attempt) return;
  const seen: Observation =
    report.outcome === "INSTALLED"
      ? { kind: "INSTALLED", at: report.receivedAt }
      : { kind: "FAILED", at: report.receivedAt, reason: report.reason ?? "Install failed" };
  await update(store, attempt, (a) => observe(rollout, a, seen));
}

export async function markSilent(
  store: Store,
  rollout: Rollout,
  attempt: Attempt,
  now: Millis,
): Promise<boolean> {
  const latest = await update(store, attempt, (a) =>
    observe(rollout, a, { kind: "TIME_PASSED", at: now }),
  );
  return latest !== attempt;
}

function confirmRolledBack(attempt: Attempt): Attempt | null {
  if (attempt.rolledBack) return null;
  const { deadline: _deadline, ...rest } = attempt;
  return { ...rest, rolledBack: true, rev: attempt.rev + 1 };
}

/** Reads, decides, writes; and starts over with fresh data if someone else wrote in between. */
async function update(
  store: Store,
  start: Attempt,
  change: (attempt: Attempt) => Attempt | null,
): Promise<Attempt> {
  let attempt = start;
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const next = change(attempt);
    if (!next) return attempt;
    if (await store.replaceAttempt(attempt, next)) return next;
    const fresh = await store.getAttempt(attempt.rolloutId, attempt.deviceId);
    if (!fresh) return attempt;
    attempt = fresh;
  }
  throw new Error(`Gave up updating ${start.deviceId}: too many simultaneous writers.`);
}
