import { createHash } from "node:crypto";

const BUCKETS = 10_000;

/**
 * Gives a device a fixed place in the queue for one rollout. Hashing with the rollout id means the
 * same devices are not the test subjects every time, and nobody has to store a list.
 */
export function bucketOf(rolloutId: string, deviceId: string): number {
  return createHash("sha256").update(`${rolloutId}:${deviceId}`).digest().readUInt32BE(0) % BUCKETS;
}

/** Reach only ever grows, so a device that is in stays in. */
export const isWithinReach = (rolloutId: string, deviceId: string, reach: number): boolean =>
  reach >= 100 || bucketOf(rolloutId, deviceId) < (reach / 100) * BUCKETS;

/** Expected number of new devices in one stage. */
export function stageSize(stages: readonly number[], stage: number, fleetSize: number): number {
  const share = (stages[stage] ?? 0) - (stage === 0 ? 0 : (stages[stage - 1] ?? 0));
  return (share / 100) * fleetSize;
}
