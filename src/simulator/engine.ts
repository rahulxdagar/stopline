import type { Judge } from "../core/evaluate.ts";
import { sequentialJudge } from "../core/evaluate.ts";
import type { Policy, RolloutStatus } from "../core/types.ts";
import { applyReport, checkIn, type Instruction, type Report } from "../service/devices.ts";
import { startRollout } from "../service/operators.ts";
import { supervise } from "../service/supervise.ts";
import { MemoryStore } from "../store/memory.ts";
import { between, seeded } from "./random.ts";
import { fateOf, MODELS, pickModel, type Scenario } from "./scenario.ts";

const OLD = "1.0.0";
const NEW = "1.1.0";
const CHECK_IN_S = 300;
const EVALUATE_S = 60;
const HORIZON_S = 24 * 3600;
/** Keep going after the verdict, so installs already under way are counted too. */
const AFTERMATH_S = 20 * 60;

export interface SimulationInput {
  scenario: Scenario;
  policy: Policy;
  judge?: Judge;
  fleetSize: number;
  seed: number;
}

export interface SimulationResult {
  status: RolloutStatus;
  /** Devices the update itself broke. The number that matters. */
  broken: number;
  /** Devices that ran or tried to run the update. */
  exposed: number;
  /** Seconds until the rollout stopped or finished. */
  decidedAfter: number;
  stage: number;
  reason: string;
}

interface Device {
  id: string;
  model: string;
  version: string;
  dead: boolean;
  busy: boolean;
  inOutage: boolean;
  offlineUntil: number;
}

/**
 * Plays one rollout from start to finish with the real services and a pretend clock. A day of
 * factory time takes a fraction of a second, so rules can be compared over thousands of rollouts.
 */
export async function simulate(input: SimulationInput): Promise<SimulationResult> {
  const { scenario, policy, fleetSize, seed } = input;
  const judge = input.judge ?? sequentialJudge;
  const random = seeded(seed);
  const store = new MemoryStore();
  const agenda = new Agenda();
  const id = `sim-${seed}`;
  const epoch = Date.UTC(2027, 0, 4);
  const toMs = (seconds: number) => epoch + Math.round(seconds * 1000);

  const rollout = await startRollout(
    store,
    {
      id,
      fromVersion: OLD,
      toVersion: NEW,
      fleetSize,
      models: MODELS.map((model) => model.name),
      policy,
    },
    "simulator",
    epoch,
  );
  const result: SimulationResult = {
    status: rollout.status,
    broken: 0,
    exposed: 0,
    decidedAfter: HORIZON_S,
    stage: 0,
    reason: "",
  };
  let stopAt = HORIZON_S;

  /** Reports go through a queue: a little late, sometimes twice, very rarely not at all. */
  const report = (now: number, body: Omit<Report, "receivedAt" | "rolloutId">) => {
    if (random() < 0.005) return;
    const message = { ...body, rolloutId: id, receivedAt: toMs(now) };
    const copies = random() < 0.05 ? 2 : 1;
    for (let i = 0; i < copies; i++) {
      agenda.add(now + between(random, 0, 5), () => applyReport(store, message));
    }
  };

  const install = (device: Device, now: number) => {
    device.busy = true;
    agenda.add(now + between(random, 30, 120), async (done) => {
      device.busy = false;
      result.exposed += 1;
      const fate = fateOf(scenario, device.model, random);
      if (fate.kind === "INSTALL_FAILS") {
        if (fate.causedByUpdate) result.broken += 1;
        report(done, { deviceId: device.id, outcome: "FAILED", reason: "Install failed" });
        return;
      }
      if (fate.kind === "CRASHES" && fate.afterSeconds === 0) {
        device.dead = true;
        result.broken += 1;
        return;
      }
      device.version = NEW;
      if (fate.kind === "DROPS_OUT") {
        device.offlineUntil = done + between(random, 2, 12) * 3600;
        return;
      }
      report(done, { deviceId: device.id, outcome: "INSTALLED" });
      if (fate.kind === "CRASHES") {
        agenda.add(done + fate.afterSeconds, async () => {
          // A device that was rolled back in time is saved.
          if (device.version !== NEW || device.dead) return;
          device.dead = true;
          result.broken += 1;
        });
      }
    });
  };

  const obey = (device: Device, instruction: Instruction, now: number) => {
    if (instruction.action === "INSTALL") install(device, now);
    if (instruction.action === "ROLL_BACK") {
      device.busy = true;
      agenda.add(now + 60, async () => {
        device.busy = false;
        device.version = OLD;
      });
    }
  };

  const hello = (device: Device) => async (now: number) => {
    if (device.dead) return;
    agenda.add(now + CHECK_IN_S * between(random, 0.9, 1.1), hello(device));
    const { outage } = scenario;
    const cutOff =
      outage !== undefined &&
      device.inOutage &&
      now >= outage.startSeconds &&
      now < outage.startSeconds + outage.lengthSeconds;
    if (device.busy || cutOff || now < device.offlineUntil) return;
    const { id: deviceId, model, version } = device;
    obey(device, await checkIn(store, { deviceId, model, version, healthy: true }, toMs(now)), now);
  };

  const evaluate = async (now: number) => {
    const outcome = await supervise(store, toMs(now), judge);
    if (["HALT", "PAUSE", "COMPLETE"].includes(outcome.action)) {
      result.decidedAfter = now;
      result.reason = outcome.reason;
      stopAt = Math.min(stopAt, now + AFTERMATH_S);
    } else {
      agenda.add(now + EVALUATE_S, evaluate);
    }
  };

  for (let i = 0; i < fleetSize; i++) {
    const device: Device = {
      id: `device-${i}`,
      model: pickModel(random),
      version: OLD,
      dead: false,
      busy: false,
      inOutage: random() < (scenario.outage?.share ?? 0),
      // One in twenty is switched off at first and appears during the day.
      offlineUntil: random() < 0.05 ? between(random, 0, 12) * 3600 : 0,
    };
    agenda.add(between(random, 0, CHECK_IN_S), hello(device));
  }
  agenda.add(EVALUATE_S, evaluate);

  for (let next = agenda.next(); next && next.at <= stopAt; next = agenda.next()) {
    await next.run(next.at);
  }
  const final = await store.getRollout(id);
  return { ...result, status: final?.status ?? result.status, stage: final?.stage ?? 0 };
}

interface Entry {
  at: number;
  run: (now: number) => Promise<void>;
}

/** Everything that is going to happen, soonest first. A binary heap. */
class Agenda {
  #heap: Entry[] = [];

  add(at: number, run: Entry["run"]): void {
    const heap = this.#heap;
    let i = heap.push({ at, run }) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.#at(parent) <= this.#at(i)) break;
      this.#swap(i, parent);
      i = parent;
    }
  }

  next(): Entry | undefined {
    const heap = this.#heap;
    const first = heap[0];
    const last = heap.pop();
    if (first && last && first !== last) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const [left, right] = [2 * i + 1, 2 * i + 2];
        const child = this.#at(right) < this.#at(left) ? right : left;
        if (this.#at(child) >= this.#at(i)) break;
        this.#swap(i, child);
        i = child;
      }
    }
    return first;
  }

  #at(i: number): number {
    return this.#heap[i]?.at ?? Number.POSITIVE_INFINITY;
  }

  #swap(i: number, j: number): void {
    const [a, b] = [this.#heap[i], this.#heap[j]];
    if (a && b) [this.#heap[i], this.#heap[j]] = [b, a];
  }
}
