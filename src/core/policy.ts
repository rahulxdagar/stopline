import { stageSize } from "./cohort.ts";
import { devicesNeededToPass } from "./evidence.ts";
import type { Policy } from "./types.ts";

export const defaultPolicy: Policy = {
  stages: [5, 25, 100],
  expectedFailureRate: 0.02,
  unacceptableFailureRate: 0.1,
  falseHaltRisk: 0.01,
  missedFaultRisk: 0.05,
  installWindowSeconds: 15 * 60,
  soakSeconds: 10 * 60,
  silenceGraceSeconds: 15 * 60,
  minStageSeconds: 30 * 60,
  maxStageSeconds: 6 * 60 * 60,
};

/** Problems that would make the safety check useless. Empty means the policy is sound. */
export function policyProblems(policy: Policy, fleetSize: number): string[] {
  const problems: string[] = [];
  const { stages } = policy;

  if (stages.at(-1) !== 100) problems.push("The last stage must be 100 percent.");
  if (stages.some((percent, i) => percent <= (i === 0 ? 0 : (stages[i - 1] ?? 0)))) {
    problems.push("Each stage must be larger than the one before it.");
  }
  if (policy.expectedFailureRate >= policy.unacceptableFailureRate) {
    problems.push("The unacceptable failure rate must be higher than the expected one.");
  }
  if (policy.minStageSeconds > policy.maxStageSeconds) {
    problems.push("The minimum stage time cannot be longer than the maximum.");
  }
  if (problems.length > 0) return problems;

  const needed = devicesNeededToPass(policy);
  stages.forEach((percent, i) => {
    const size = Math.floor(stageSize(stages, i, fleetSize));
    if (size < needed) {
      problems.push(
        `Stage ${i + 1} (${percent}%) adds about ${size} devices, but it takes at least ${needed} ` +
          "to show an update is safe at these failure rates. Use a larger stage.",
      );
    }
  });
  return problems;
}
