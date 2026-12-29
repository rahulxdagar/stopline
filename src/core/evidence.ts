import type { Policy, StateCounts } from "./types.ts";

/**
 * Wald's sequential probability ratio test.
 *
 * We look at a rollout every minute. A normal "is the failure rate above 5%?" test assumes you look
 * once; look a hundred times and noise will cross the line sooner or later. This test is built for
 * looking repeatedly: it keeps a running score, and its error rates hold whenever we stop.
 *
 *   score = failures * ln(p1 / p0) + successes * ln((1 - p1) / (1 - p0))
 *
 * p0 is the failure rate we expect, p1 the one we refuse to ship. High means bad, low means fine.
 */
export interface Weights {
  perFailure: number;
  perSuccess: number;
}

export function weights(policy: Policy): Weights {
  const { expectedFailureRate: p0, unacceptableFailureRate: p1 } = policy;
  return { perFailure: Math.log(p1 / p0), perSuccess: Math.log((1 - p1) / (1 - p0)) };
}

export const score = (w: Weights, failures: number, successes: number): number =>
  failures * w.perFailure + successes * w.perSuccess;

/** Score at which the update is judged bad. `looks` splits the risk between several tests. */
export const haltLine = (policy: Policy, looks: number): number =>
  Math.log((1 - policy.missedFaultRisk) / (policy.falseHaltRisk / looks));

/** Score at which the update is judged fine. */
export const passLine = (policy: Policy): number =>
  Math.log(policy.missedFaultRisk / (1 - policy.falseHaltRisk));

export const failuresIn = (c: StateCounts): number => c.FAILED + c.SILENT;
export const pendingIn = (c: StateCounts): number => c.OFFERED + c.INSTALLED;

/**
 * Results do not arrive fairly. A failed install is reported in seconds, a success only after the
 * soak, and a dead device only after its deadline. Judging on "results so far" would therefore halt
 * good updates early and pass bad ones early. So each question assumes the worst case against
 * itself: to halt, every device still pending is assumed to succeed; to pass, assumed to fail.
 */
export const haltScore = (w: Weights, c: StateCounts): number =>
  score(w, failuresIn(c), c.HEALTHY + pendingIn(c));

export const passScore = (w: Weights, c: StateCounts): number =>
  score(w, failuresIn(c) + pendingIn(c), c.HEALTHY);

/** Fewest devices that can prove an update is fine, if not one of them fails. */
export const devicesNeededToPass = (policy: Policy): number =>
  Math.ceil(passLine(policy) / weights(policy).perSuccess);
