import { policyProblems } from "../core/policy.ts";
import type { Millis, Policy, Rollout, RolloutEvent } from "../core/types.ts";
import type { Store } from "../store/store.ts";
import { SUPERVISION_MS } from "./supervise.ts";

export class Refused extends Error {
  readonly status: 400 | 404 | 409;
  readonly details: string[];
  constructor(status: 400 | 404 | 409, message: string, details: string[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export interface NewRollout {
  id: string;
  fromVersion: string;
  toVersion: string;
  fleetSize: number;
  models: string[];
  policy: Policy;
}

export async function startRollout(
  store: Store,
  input: NewRollout,
  actor: string,
  now: Millis,
): Promise<Rollout> {
  const problems = policyProblems(input.policy, input.fleetSize);
  if (problems.length > 0) throw new Refused(400, "This plan would not be safe.", problems);
  const reason = `Updating from ${input.fromVersion} to ${input.toVersion}.`;
  const rollout: Rollout = {
    ...input,
    status: "RUNNING",
    stage: 0,
    reach: input.policy.stages[0] ?? 100,
    widened: 0,
    stageStartedAt: now,
    createdAt: now,
    createdBy: actor,
    statusReason: reason,
    revision: 1,
    supervisedUntil: now + SUPERVISION_MS,
    sweepFrom: now,
  };
  const event: RolloutEvent = {
    rolloutId: rollout.id,
    revision: 1,
    at: now,
    actor,
    type: "CREATED",
    reason,
  };
  if (!(await store.createRollout(rollout, event))) {
    throw new Refused(409, "Another rollout is still open. Halt it or let it finish first.");
  }
  return rollout;
}

export type OperatorAction = "pause" | "resume" | "halt";

export async function changeRollout(
  store: Store,
  id: string,
  request: { action: OperatorAction; reason: string; expectedRevision?: number | undefined },
  actor: string,
  now: Millis,
): Promise<Rollout> {
  const { action, reason, expectedRevision } = request;
  // Halting is the one action that must not lose to a busy evaluator, so it tries again.
  for (let tries = action === "halt" ? 5 : 1; tries > 0; tries--) {
    const rollout = await store.getRollout(id);
    if (!rollout) throw new Refused(404, "No such rollout.");
    if (action === "halt" && rollout.status === "HALTED") return rollout;
    const allowed = {
      pause: rollout.status === "RUNNING",
      resume: rollout.status === "PAUSED",
      // A completed rollout can still be halted: the fault may only show up a day later.
      halt: true,
    }[action];
    if (!allowed) throw new Refused(409, `Cannot ${action} a rollout that is ${rollout.status}.`);
    if (
      action !== "halt" &&
      expectedRevision !== undefined &&
      expectedRevision !== rollout.revision
    ) {
      throw new Refused(409, "The rollout has changed since you looked at it.");
    }

    const change = {
      pause: { status: "PAUSED", type: "PAUSED" },
      resume: {
        status: "RUNNING",
        type: "RESUMED",
        stageStartedAt: now,
        supervisedUntil: now + SUPERVISION_MS,
        sweepFrom: now + rollout.policy.installWindowSeconds * 1000,
      },
      halt: { status: "HALTED", type: "HALTED" },
    } as const;
    const { type, ...fields } = change[action];
    const next: Rollout = {
      ...rollout,
      ...fields,
      statusReason: reason,
      revision: rollout.revision + 1,
    };
    const event: RolloutEvent = {
      rolloutId: id,
      revision: next.revision,
      at: now,
      actor,
      type,
      reason,
    };
    if (await store.changeRollout(next, event)) return next;
  }
  throw new Refused(409, "The rollout changed at the same moment. Look again and retry.");
}
