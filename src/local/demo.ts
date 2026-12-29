import { parseArgs } from "node:util";
import { defaultPolicy } from "../core/policy.ts";
import { play } from "../simulator/play.ts";
import { SCENARIOS, scenarioNamed } from "../simulator/scenario.ts";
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
const fleetSecret = "local-only";

const local = await startLocal({
  store: values.db ? await localStore() : new MemoryStore(),
  port: Number(values.port),
  fleetSecret,
  evaluateEveryMs: 1000,
  checkInSeconds: 4,
});
console.log(`Situations: ${SCENARIOS.map((s) => s.name).join(", ")}`);

const fleet = await play({
  deviceUrl: local.url,
  operatorUrl: local.url,
  fleetSecret,
  scenario,
  size: Number(values.devices),
  seed: Number(values.seed),
  checkInMs: 4000,
  installMs: [1000, 3000],
  // About sixty times faster than real life: an hour on the factory floor takes a minute.
  policy: {
    ...defaultPolicy,
    installWindowSeconds: 15,
    soakSeconds: 8,
    silenceGraceSeconds: 12,
    minStageSeconds: 25,
    maxStageSeconds: 240,
  },
  aftermathMs: 12_000,
  giveUpAfterMs: 6 * 60_000,
});
console.log(`${local.queue.dead.length} messages were set aside in the dead-letter queue.`);
if (values.exit) {
  fleet.stop();
  await local.close();
  process.exit(0);
}
console.log("Press Ctrl+C to stop.");
