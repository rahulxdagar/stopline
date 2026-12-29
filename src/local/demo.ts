import { parseArgs } from "node:util";
import { defaultPolicy } from "../core/policy.ts";
import type { Rollout, RolloutEvent } from "../core/types.ts";
import { LiveFleet } from "../simulator/live.ts";
import { MODELS, SCENARIOS, scenarioNamed } from "../simulator/scenario.ts";
import { MemoryStore } from "../store/memory.ts";
import { localStore } from "./dynamo.ts";
import { startLocal } from "./server.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    devices: { type: "string", default: "1000" },
    port: { type: "string", default: "4000" },
    seed: { type: "string", default: "7" },
    db: { type: "boolean", default: false },
    exit: { type: "boolean", default: false },
  },
});
const scenario = scenarioNamed(positionals[0] ?? "crash");
const size = Number(values.devices);
const fleetSecret = "local-only";

/** Sixty times faster than real life, so an hour on the factory floor takes a minute. */
const policy = {
  ...defaultPolicy,
  installWindowSeconds: 15,
  soakSeconds: 8,
  silenceGraceSeconds: 12,
  minStageSeconds: 25,
  maxStageSeconds: 240,
};

const local = await startLocal({
  store: values.db ? await localStore() : new MemoryStore(),
  port: Number(values.port),
  fleetSecret,
  evaluateEveryMs: 1000,
  checkInSeconds: 4,
});

async function call<T>(method: string, path: string, body?: object): Promise<T> {
  const response = await fetch(new URL(path, local.url), {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(answer));
  return answer as T;
}

const rollout = await call<Rollout>("POST", "/rollouts", {
  fromVersion: "4.1.0",
  toVersion: "4.2.0",
  fleetSize: size,
  models: MODELS.map((model) => model.name),
  policy,
});
const fleet = new LiveFleet({
  url: local.url,
  fleetSecret,
  scenario,
  size,
  seed: Number(values.seed),
  fromVersion: rollout.fromVersion,
  toVersion: rollout.toVersion,
  checkInMs: 4000,
  installMs: [1000, 3000],
});
fleet.start();

console.log(
  `\n${scenario.title}. ${size} devices, stored in ${values.db ? "DynamoDB" : "memory"}.`,
);
console.log(`Watch it at ${local.url}`);
console.log(`Other situations: ${SCENARIOS.map((s) => s.name).join(", ")}\n`);

const began = Date.now();
let shown = 0;
for (let ended = false; !ended; ) {
  if (Date.now() - began > 6 * 60_000) throw new Error("No decision after 6 minutes.");
  await new Promise((done) => setTimeout(done, 500));
  const { events } = await call<{ events: RolloutEvent[] }>(
    "GET",
    `/rollouts/${rollout.id}/events`,
  );
  for (const event of events.slice(shown)) {
    const at = `${Math.round((event.at - rollout.createdAt) / 1000)}s`.padStart(5);
    console.log(`${at}  ${event.type.padEnd(9)} ${event.reason}`);
    ended ||= ["HALTED", "PAUSED", "COMPLETED"].includes(event.type);
  }
  shown = events.length;
}
await new Promise((done) => setTimeout(done, 12_000));
console.log(`\nIn truth, the update broke ${fleet.broken} of ${size} devices.`);
console.log(
  `${fleet.failedRequests} failed requests, ${local.queue.dead.length} dead letters, ` +
    `${Math.round((Date.now() - began) / 1000)}s.`,
);
if (values.exit) {
  fleet.stop();
  await local.close();
  process.exit(0);
}
console.log("Press Ctrl+C to stop.");
