import { createHash } from "node:crypto";

const BUCKETS = 10_000;

/**
 * Gives a device a fixed place in the queue for one rollout. Hashing with the rollout id means the
 * same devices are not the test subjects every time, and nobody has to store a list.
 */
export function bucketOf(rolloutId: string, deviceId: string): number {
  return createHash("sha256").update(`${rolloutId}:${deviceId}`).digest().readUInt32BE(0) % BUCKETS;
}

/** The first stage that includes this device. Stages only ever grow, so nobody is dropped later. */
export function stageOf(rolloutId: string, deviceId: string, stages: readonly number[]): number {
  const bucket = bucketOf(rolloutId, deviceId);
  const index = stages.findIndex((percent) => bucket < (percent / 100) * BUCKETS);
  return index === -1 ? stages.length - 1 : index;
}

/** Expected number of new devices in one stage. */
export function stageSize(stages: readonly number[], stage: number, fleetSize: number): number {
  const share = (stages[stage] ?? 0) - (stage === 0 ? 0 : (stages[stage - 1] ?? 0));
  return (share / 100) * fleetSize;
}
