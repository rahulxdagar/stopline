import type { Policy, Rollout, RolloutEvent } from "../core/types.ts";
import { LiveFleet, type LiveFleetOptions } from "./live.ts";
import { MODELS, type Scenario } from "./scenario.ts";

export interface PlayOptions
  extends Pick<LiveFleetOptions, "size" | "seed" | "checkInMs" | "installMs" | "fleetSecret"> {
  /** Where devices call in. */
  deviceUrl: string;
  /** Where operators call in. For AWS this is the signing proxy on this computer. */
  operatorUrl: string;
  scenario: Scenario;
  policy: Policy;
  /** How long to keep watching after the decision, to see devices roll back. */
  aftermathMs: number;
  giveUpAfterMs: number;
}

/** Starts a rollout, plays a fleet against it, and prints every decision as it happens. */
export async function play(options: PlayOptions): Promise<LiveFleet> {
  const { operatorUrl, scenario, policy, size, aftermathMs, giveUpAfterMs } = options;

  const call = async <T>(method: string, path: string, body?: object): Promise<T> => {
    const response = await fetch(new URL(path, operatorUrl), {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(answer)}`);
    return answer as T;
  };

  const rollout = await call<Rollout>("POST", "/rollouts", {
    fromVersion: "4.1.0",
    toVersion: "4.2.0",
    fleetSize: size,
    models: MODELS.map((model) => model.name),
    policy,
  });
  const { fromVersion, toVersion } = rollout;
  const fleet = new LiveFleet({ ...options, url: options.deviceUrl, fromVersion, toVersion });
  fleet.start();
  console.log(`\n${scenario.title}. ${size} devices.\nWatch it at ${operatorUrl}\n`);

  const began = Date.now();
  let shown = 0;
  for (let ended = false; !ended; ) {
    if (Date.now() - began > giveUpAfterMs) throw new Error("No decision in time.");
    await sleep(1000);
    const path = `/rollouts/${rollout.id}/events`;
    const { events } = await call<{ events: RolloutEvent[] }>("GET", path);
    for (const event of events.slice(shown)) {
      const at = `${Math.round((event.at - rollout.createdAt) / 1000)}s`.padStart(5);
      console.log(`${at}  ${event.type.padEnd(9)} ${event.reason}`);
      ended ||= ["HALTED", "PAUSED", "COMPLETED"].includes(event.type);
    }
    shown = events.length;
  }
  await sleep(aftermathMs);
  console.log(`\nIn truth, the update broke ${fleet.broken} of ${size} devices.`);
  console.log(`${fleet.failedRequests} requests failed.`);
  return fleet;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
