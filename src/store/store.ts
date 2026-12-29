import type { Attempt, CountRow, Millis, Rollout, RolloutEvent } from "../core/types.ts";

export interface AttemptPage {
  attempts: Attempt[];
  cursor?: string;
}

/** Every write either applies completely or not at all, and says which. */
export interface Store {
  /** False if another rollout is still open: a fleet follows one rollout at a time. */
  createRollout(rollout: Rollout, event: RolloutEvent): Promise<boolean>;
  /** The rollout devices should follow now, including one that was halted and must be undone. */
  currentRollout(): Promise<Rollout | null>;
  getRollout(id: string): Promise<Rollout | null>;
  listRollouts(): Promise<Rollout[]>;
  /** Saves a status or stage change with its event. False if the revision has moved on. */
  changeRollout(next: Rollout, event: RolloutEvent): Promise<boolean>;
  /** Never touches status or stage, so it cannot undo a halt. */
  extendSupervision(id: string, until: Millis, sweepFrom: Millis): Promise<void>;

  getAttempt(rolloutId: string, deviceId: string): Promise<Attempt | null>;
  /** False if this device already has an attempt. Counts it in the same step. */
  createAttempt(attempt: Attempt): Promise<boolean>;
  /** False if the attempt changed since `before` was read. Moves the counts in the same step. */
  replaceAttempt(before: Attempt, after: Attempt): Promise<boolean>;
  listAttempts(rolloutId: string, cursor?: string): Promise<AttemptPage>;
  overdueAttempts(rolloutId: string, now: Millis, limit: number): Promise<Attempt[]>;

  counts(rolloutId: string): Promise<CountRow[]>;
  events(rolloutId: string): Promise<RolloutEvent[]>;
}

export const isOpen = (rollout: Rollout): boolean =>
  rollout.status === "RUNNING" || rollout.status === "PAUSED";
