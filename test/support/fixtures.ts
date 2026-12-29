import { bucketOf } from "../../src/core/cohort.ts";
import { defaultPolicy } from "../../src/core/policy.ts";
import type { Attempt, CountRow, Policy, Rollout } from "../../src/core/types.ts";
import { emptyCounts } from "../../src/core/types.ts";
import { type NewRollout, startRollout } from "../../src/service/operators.ts";
import type { Store } from "../../src/store/store.ts";

export const T0 = Date.UTC(2027, 0, 4, 9);
export const seconds = (n: number): number => n * 1000;
export const minutes = (n: number): number => n * 60_000;

export const plan = (id: string, policy: Partial<Policy> = {}): NewRollout => ({
  id,
  fromVersion: "1.0.0",
  toVersion: "1.1.0",
  fleetSize: 2000,
  models: ["press", "robot", "sensor"],
  policy: { ...defaultPolicy, ...policy },
});

export const start = (store: Store, id: string, policy: Partial<Policy> = {}): Promise<Rollout> =>
  startRollout(store, plan(id, policy), "tester", T0);

export const row = (over: Partial<CountRow>): CountRow => ({
  stage: 0,
  model: "press",
  rolledBack: 0,
  ...emptyCounts(),
  ...over,
});

export const attemptFor = (rollout: Rollout, over: Partial<Attempt> = {}): Attempt => ({
  rolloutId: rollout.id,
  deviceId: "d-1",
  model: "press",
  stage: 0,
  state: "OFFERED",
  offeredAt: T0,
  deadline: T0 + minutes(15),
  rolledBack: false,
  rev: 1,
  ...over,
});

/** Device ids inside the first stage, or outside it but below `reach` percent. */
export function devicesIn(rollout: Rollout, count: number, inside = true, reach = 100): string[] {
  const first = (rollout.policy.stages[0] ?? 0) * 100;
  const found: string[] = [];
  for (let i = 0; found.length < count; i++) {
    const id = `device-${i}`;
    const bucket = bucketOf(rollout.id, id);
    if (bucket < first === inside && bucket < reach * 100) found.push(id);
  }
  return found;
}
