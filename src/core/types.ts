/** All times are milliseconds since the epoch, taken from the server's clock, never a device's. */
export type Millis = number;

export type RolloutStatus = "RUNNING" | "PAUSED" | "HALTED" | "COMPLETED";

export interface Policy {
  /** Share of the fleet, in percent, that may have the update at each stage. Ends at 100. */
  stages: number[];
  /** Failure rate we expect even from a good update: flaky installs, devices going offline. */
  expectedFailureRate: number;
  /** Failure rate that must never reach the whole fleet. */
  unacceptableFailureRate: number;
  /** Chance of stopping a good update that we accept, over the whole rollout. */
  falseHaltRisk: number;
  /** Chance of passing a bad update that we accept, per stage. */
  missedFaultRisk: number;
  /** How long a device may take to install before silence counts as a failure. */
  installWindowSeconds: number;
  /** How long a device must run the new version before a healthy check-in counts. */
  soakSeconds: number;
  /** How late a check-in may be before we worry. Healthy devices get twice this. */
  silenceGraceSeconds: number;
  minStageSeconds: number;
  /** After this long without a clear answer, stop and ask a person. */
  maxStageSeconds: number;
}

export interface Rollout {
  id: string;
  fromVersion: string;
  toVersion: string;
  fleetSize: number;
  models: string[];
  policy: Policy;
  status: RolloutStatus;
  stage: number;
  /** Share of the fleet, in percent, that may have the update right now. */
  reach: number;
  /** How often this stage was given a few more devices because the evidence was not clear. */
  widened: number;
  /** When the stage began or was last widened. */
  stageStartedAt: Millis;
  createdAt: Millis;
  createdBy: string;
  /** Why the rollout is in its current status, in words an operator can act on. */
  statusReason: string;
  /** Goes up on every status or stage change. Guards against two writers. */
  revision: number;
  /** Offers are only made before this time. The evaluator keeps pushing it forward. */
  supervisedUntil: Millis;
  /** Silence is not held against devices before this time, because we had told them to wait. */
  sweepFrom: Millis;
}

export const isOpen = (rollout: Rollout): boolean =>
  rollout.status === "RUNNING" || rollout.status === "PAUSED";

/**
 * OFFERED    the device was told to install
 * INSTALLED  it says the new version is on, but has not proved it stays up
 * HEALTHY    it checked in healthy after the soak, and is still being heard from
 * FAILED     the install failed, it reported a problem, or it fell back
 * SILENT     we stopped hearing from it. A crashed device looks exactly like this.
 */
export type AttemptState = "OFFERED" | "INSTALLED" | "HEALTHY" | "FAILED" | "SILENT";

export interface Attempt {
  rolloutId: string;
  deviceId: string;
  model: string;
  /** The stage the rollout was in when this device got its offer. */
  stage: number;
  state: AttemptState;
  offeredAt: Millis;
  installedAt?: Millis;
  /** When silence becomes a failure. Not set once FAILED or SILENT. */
  deadline?: Millis;
  reason?: string;
  /** Confirmed running the old version after a halt. */
  rolledBack: boolean;
  rev: number;
}

export type StateCounts = Record<AttemptState, number>;

export interface CountRow extends StateCounts {
  stage: number;
  model: string;
  rolledBack: number;
}

export interface RolloutEvent {
  rolloutId: string;
  revision: number;
  at: Millis;
  actor: string;
  type: "CREATED" | "ADVANCED" | "WIDENED" | "HALTED" | "PAUSED" | "RESUMED" | "COMPLETED";
  reason: string;
  counts?: StateCounts;
}

export const ATTEMPT_STATES: readonly AttemptState[] = [
  "OFFERED",
  "INSTALLED",
  "HEALTHY",
  "FAILED",
  "SILENT",
];

export const emptyCounts = (): StateCounts => ({
  OFFERED: 0,
  INSTALLED: 0,
  HEALTHY: 0,
  FAILED: 0,
  SILENT: 0,
});

export function sumCounts(rows: Iterable<StateCounts>): StateCounts {
  const total = emptyCounts();
  for (const row of rows) for (const state of ATTEMPT_STATES) total[state] += row[state];
  return total;
}
