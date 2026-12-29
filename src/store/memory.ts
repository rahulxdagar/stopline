import {
  type Attempt,
  type CountRow,
  emptyCounts,
  type Millis,
  type Rollout,
  type RolloutEvent,
} from "../core/types.ts";
import { type AttemptPage, isOpen, type Store } from "./store.ts";

/** Same behaviour as the DynamoDB store, for simulations and fast tests. */
export class MemoryStore implements Store {
  #rollouts = new Map<string, Rollout>();
  #current: string | null = null;
  #attempts = new Map<string, Map<string, Attempt>>();
  #waiting = new Map<string, Map<string, Attempt>>();
  #counts = new Map<string, Map<string, CountRow>>();
  #events = new Map<string, RolloutEvent[]>();

  async createRollout(rollout: Rollout, event: RolloutEvent): Promise<boolean> {
    const current = this.#current ? this.#rollouts.get(this.#current) : undefined;
    if ((current && isOpen(current)) || this.#rollouts.has(rollout.id)) return false;
    this.#rollouts.set(rollout.id, rollout);
    this.#current = rollout.id;
    this.#attempts.set(rollout.id, new Map());
    this.#waiting.set(rollout.id, new Map());
    this.#counts.set(rollout.id, new Map());
    this.#events.set(rollout.id, [event]);
    return true;
  }

  async currentRollout(): Promise<Rollout | null> {
    return this.#current ? (this.#rollouts.get(this.#current) ?? null) : null;
  }

  async getRollout(id: string): Promise<Rollout | null> {
    return this.#rollouts.get(id) ?? null;
  }

  async listRollouts(): Promise<Rollout[]> {
    return [...this.#rollouts.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async changeRollout(next: Rollout, event: RolloutEvent): Promise<boolean> {
    if (this.#rollouts.get(next.id)?.revision !== next.revision - 1) return false;
    if (!isOpen(next) && this.#current !== next.id) return false;
    this.#rollouts.set(next.id, next);
    this.#events.get(next.id)?.push(event);
    return true;
  }

  async extendSupervision(id: string, until: Millis, sweepFrom: Millis): Promise<void> {
    const rollout = this.#rollouts.get(id);
    if (rollout) this.#rollouts.set(id, { ...rollout, supervisedUntil: until, sweepFrom });
  }

  async getAttempt(rolloutId: string, deviceId: string): Promise<Attempt | null> {
    return this.#attempts.get(rolloutId)?.get(deviceId) ?? null;
  }

  async createAttempt(attempt: Attempt): Promise<boolean> {
    const attempts = this.#attempts.get(attempt.rolloutId);
    if (!attempts || attempts.has(attempt.deviceId)) return false;
    this.#save(attempts, attempt);
    this.#row(attempt)[attempt.state] += 1;
    return true;
  }

  async replaceAttempt(before: Attempt, after: Attempt): Promise<boolean> {
    const attempts = this.#attempts.get(before.rolloutId);
    if (attempts?.get(before.deviceId)?.rev !== before.rev) return false;
    this.#save(attempts, after);
    const row = this.#row(before);
    row[before.state] -= 1;
    row[after.state] += 1;
    if (after.rolledBack && !before.rolledBack) row.rolledBack += 1;
    return true;
  }

  async listAttempts(rolloutId: string): Promise<AttemptPage> {
    return { attempts: [...(this.#attempts.get(rolloutId)?.values() ?? [])] };
  }

  async overdueAttempts(rolloutId: string, now: Millis, limit: number): Promise<Attempt[]> {
    const overdue: Attempt[] = [];
    for (const attempt of this.#waiting.get(rolloutId)?.values() ?? []) {
      if (attempt.deadline !== undefined && attempt.deadline <= now) overdue.push(attempt);
      if (overdue.length === limit) break;
    }
    return overdue;
  }

  async counts(rolloutId: string): Promise<CountRow[]> {
    return [...(this.#counts.get(rolloutId)?.values() ?? [])];
  }

  async events(rolloutId: string): Promise<RolloutEvent[]> {
    return [...(this.#events.get(rolloutId) ?? [])];
  }

  #save(attempts: Map<string, Attempt>, attempt: Attempt): void {
    attempts.set(attempt.deviceId, attempt);
    const waiting = this.#waiting.get(attempt.rolloutId);
    if (attempt.deadline === undefined) waiting?.delete(attempt.deviceId);
    else waiting?.set(attempt.deviceId, attempt);
  }

  #row({ rolloutId, stage, model }: Attempt): CountRow {
    const rows = this.#counts.get(rolloutId) ?? new Map<string, CountRow>();
    const key = `${stage}#${model}`;
    const row = rows.get(key) ?? { stage, model, rolledBack: 0, ...emptyCounts() };
    rows.set(key, row);
    return row;
  }
}
