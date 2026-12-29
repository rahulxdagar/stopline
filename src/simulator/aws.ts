import { parseArgs } from "node:util";
import { defaultPolicy } from "../core/policy.ts";
import { play } from "./play.ts";
import { scenarioNamed } from "./scenario.ts";

/** Plays a fleet against the deployed system. Needs `npm run dashboard` in another terminal. */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    devices: { type: "string", default: "1000" },
    seed: { type: "string", default: "7" },
    dashboard: { type: "string", default: "http://localhost:4000" },
  },
});
const { API_URL, FLEET_SECRET } = process.env;
if (!API_URL || !FLEET_SECRET) throw new Error("Set API_URL and FLEET_SECRET first.");

const fleet = await play({
  deviceUrl: API_URL,
  operatorUrl: values.dashboard,
  fleetSecret: FLEET_SECRET,
  scenario: scenarioNamed(positionals[0] ?? "crash"),
  size: Number(values.devices),
  seed: Number(values.seed),
  // 1,000 devices every 30 seconds is 33 requests a second. The API is limited to 50.
  checkInMs: 30_000,
  installMs: [5_000, 20_000],
  // The evaluator runs once a minute in AWS, so this cannot be as fast as the local demo.
  policy: {
    ...defaultPolicy,
    installWindowSeconds: 120,
    soakSeconds: 60,
    silenceGraceSeconds: 90,
    minStageSeconds: 240,
    maxStageSeconds: 1800,
  },
  aftermathMs: 60_000,
  giveUpAfterMs: 60 * 60_000,
});
fleet.stop();
process.exit(0);
