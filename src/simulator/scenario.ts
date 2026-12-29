import type { Random } from "./random.ts";
import { between } from "./random.ts";

export const MODELS = [
  { name: "press", share: 0.6 },
  { name: "robot", share: 0.3 },
  { name: "sensor", share: 0.1 },
] as const;

export interface Fault {
  /** crash: dies on first start and says nothing. report: the install fails and it says so. */
  kind: "crash" | "report";
  /** Share of affected devices that break. */
  share: number;
  /** Only these models are affected. All of them if missing. */
  models?: string[];
  /** For crashes: how many seconds after installing, picked evenly from this range. */
  after?: [number, number];
}

export interface Scenario {
  name: string;
  title: string;
  fault?: Fault;
  /** Multiplies the normal failures, for a fleet that is less reliable than we were told. */
  noise?: number;
  /** Part of the fleet loses its network for a while, which is nobody's fault. */
  outage?: { share: number; startSeconds: number; lengthSeconds: number };
}

/** Things that go wrong with any update, good or bad. Together they are the expected 2%. */
export const NATURAL_INSTALL_FAILURE = 0.01;
export const NATURAL_DROPOUT = 0.01;

export const SCENARIOS: Scenario[] = [
  { name: "good", title: "A good update" },
  { name: "crash", title: "Crashes 60% of devices", fault: { kind: "crash", share: 0.6 } },
  { name: "install", title: "Fails to install on 30%", fault: { kind: "report", share: 0.3 } },
  {
    name: "one-model",
    title: "Crashes 80% of one model (a tenth of the fleet)",
    fault: { kind: "crash", share: 0.8, models: ["sensor"] },
  },
  { name: "subtle", title: "Crashes 10% of devices", fault: { kind: "crash", share: 0.1 } },
  {
    name: "late",
    title: "Crashes 60%, but 5 to 60 minutes after installing",
    fault: { kind: "crash", share: 0.6, after: [300, 3600] },
  },
  {
    name: "outage",
    title: "A good update, while 30% of sites lose their network for 2 hours",
    outage: { share: 0.3, startSeconds: 45 * 60, lengthSeconds: 2 * 3600 },
  },
  { name: "noisy", title: "A good update on a fleet that fails twice as often", noise: 2 },
];

export function scenarioNamed(name: string): Scenario {
  const found = SCENARIOS.find((scenario) => scenario.name === name);
  if (!found) {
    throw new Error(`No scenario "${name}". Try: ${SCENARIOS.map((s) => s.name).join(", ")}`);
  }
  return found;
}

export function pickModel(random: Random): string {
  let left = random();
  for (const model of MODELS) {
    left -= model.share;
    if (left < 0) return model.name;
  }
  return MODELS[0].name;
}

/** What installing the update will do to one device. The rollout system never sees this. */
export type Fate =
  | { kind: "WORKS" }
  | { kind: "INSTALL_FAILS"; causedByUpdate: boolean }
  | { kind: "DROPS_OUT" }
  | { kind: "CRASHES"; afterSeconds: number };

export function fateOf(scenario: Scenario, model: string, random: Random): Fate {
  const { fault } = scenario;
  if (fault && (!fault.models || fault.models.includes(model)) && random() < fault.share) {
    if (fault.kind === "report") return { kind: "INSTALL_FAILS", causedByUpdate: true };
    return { kind: "CRASHES", afterSeconds: fault.after ? between(random, ...fault.after) : 0 };
  }
  const luck = random() / (scenario.noise ?? 1);
  if (luck < NATURAL_INSTALL_FAILURE) return { kind: "INSTALL_FAILS", causedByUpdate: false };
  if (luck < NATURAL_INSTALL_FAILURE + NATURAL_DROPOUT) return { kind: "DROPS_OUT" };
  return { kind: "WORKS" };
}
