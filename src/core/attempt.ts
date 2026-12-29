import type { Attempt, Millis, Policy, Rollout } from "./types.ts";

/** Something we learned about a device, stamped with the time the server learned it. */
export type Observation =
  | { kind: "INSTALLED"; at: Millis }
  | { kind: "FAILED"; at: Millis; reason: string }
  | { kind: "CHECK_IN"; at: Millis; version: string; healthy: boolean }
  | { kind: "TIME_PASSED"; at: Millis };

const afterInstall = (policy: Policy, installedAt: Millis): Millis =>
  installedAt + (policy.soakSeconds + policy.silenceGraceSeconds) * 1000;

export function newAttempt(
  rollout: Rollout,
  device: { id: string; model: string; stage: number },
  now: Millis,
): Attempt {
  return {
    rolloutId: rollout.id,
    deviceId: device.id,
    model: device.model,
    stage: device.stage,
    state: "OFFERED",
    offeredAt: now,
    deadline: now + rollout.policy.installWindowSeconds * 1000,
    rolledBack: false,
    rev: 1,
  };
}

/**
 * Works out what an observation changes. Returns null when it changes nothing, which is what makes
 * duplicate and late messages harmless: the second copy has no effect to apply.
 *
 * Two rules keep the result from depending on arrival order. FAILED is final, so a success that
 * shows up late cannot hide a failure. SILENT is not, because a device can simply have been offline.
 */
export function observe(rollout: Rollout, attempt: Attempt, seen: Observation): Attempt | null {
  const { policy } = rollout;
  const { state } = attempt;
  if (state === "FAILED") return null;

  const settle = (to: "HEALTHY" | "FAILED" | "SILENT", reason?: string): Attempt => {
    const { deadline: _deadline, reason: _reason, ...rest } = attempt;
    return { ...rest, state: to, rev: attempt.rev + 1, ...(reason ? { reason } : {}) };
  };
  const install = (): Attempt => ({
    ...attempt,
    state: "INSTALLED",
    installedAt: seen.at,
    deadline: afterInstall(policy, seen.at),
    rev: attempt.rev + 1,
  });

  switch (seen.kind) {
    case "FAILED":
      return settle("FAILED", seen.reason);

    case "INSTALLED":
      return state === "OFFERED" ? install() : null;

    case "TIME_PASSED":
      if (attempt.deadline === undefined || seen.at < attempt.deadline) return null;
      return settle(
        "SILENT",
        state === "OFFERED" ? "No word after the offer" : "No word after installing",
      );

    case "CHECK_IN": {
      if (seen.version === rollout.toVersion) {
        if (!seen.healthy) return settle("FAILED", "Unhealthy on the new version");
        if (state === "HEALTHY") return null;
        // Already running it, so the "installed" report is late or lost. The soak starts now.
        if (attempt.installedAt === undefined) {
          return state === "OFFERED" ? install() : { ...attempt, ...restartSoak(attempt, seen.at) };
        }
        const soaked = seen.at >= attempt.installedAt + policy.soakSeconds * 1000;
        return soaked ? settle("HEALTHY") : null;
      }
      // Back on the old version after installing the new one: it did not survive.
      return state === "INSTALLED" || state === "HEALTHY"
        ? settle("FAILED", "Fell back to the old version")
        : null;
    }
  }
}

/** A device we had given up on turns up running the new version. It still has to prove itself. */
const restartSoak = (attempt: Attempt, at: Millis): Pick<Attempt, "installedAt" | "rev"> => ({
  installedAt: at,
  rev: attempt.rev + 1,
});
