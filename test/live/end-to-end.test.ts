import { describe, it, type TestContext } from "vitest";
import type { Rollout, RolloutEvent } from "../../src/core/types.ts";
import { startLocal } from "../../src/local/server.ts";
import { LiveFleet } from "../../src/simulator/live.ts";
import { MODELS, scenarioNamed } from "../../src/simulator/scenario.ts";
import { MemoryStore } from "../../src/store/memory.ts";

/** Real HTTP, real signatures, real handlers; only the clock settings are short. */
async function play(name: string, { onTestFinished }: TestContext) {
  const local = await startLocal({
    store: new MemoryStore(),
    port: 0,
    fleetSecret: "test",
    evaluateEveryMs: 250,
    checkInSeconds: 1,
  });
  onTestFinished(local.close);
  const response = await fetch(`${local.url}/rollouts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      fleetSize: 400,
      models: MODELS.map((model) => model.name),
      policy: {
        stages: [25, 100],
        installWindowSeconds: 3,
        soakSeconds: 1,
        silenceGraceSeconds: 2,
        minStageSeconds: 5,
        maxStageSeconds: 20,
      },
    }),
  });
  const rollout = (await response.json()) as Rollout;
  const fleet = new LiveFleet({
    url: local.url,
    fleetSecret: "test",
    scenario: scenarioNamed(name),
    size: 400,
    seed: 11,
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    checkInMs: 700,
    installMs: [100, 400],
  });
  fleet.start();
  onTestFinished(() => fleet.stop());

  const read = async () => {
    const get = async (path: string) => (await fetch(`${local.url}/rollouts/${path}`)).json();
    const about = (await get(rollout.id)) as { rollout: Rollout };
    const log = (await get(`${rollout.id}/events`)) as { events: RolloutEvent[] };
    return { ...about, ...log };
  };
  let state = await read();
  while (state.rollout.status === "RUNNING") {
    await new Promise((done) => setTimeout(done, 200));
    state = await read();
  }
  return { ...state, fleet, local };
}

describe.concurrent("a whole rollout over HTTP", () => {
  it("stops an update that kills devices, inside the first stage", async (test) => {
    const { expect } = test;
    const { rollout, events, fleet, local } = await play("crash", test);
    expect(rollout).toMatchObject({ status: "HALTED", stage: 0 });
    expect(events.map((e) => e.type)).toEqual(["CREATED", "HALTED"]);
    expect(fleet.broken).toBeGreaterThan(0);
    expect(fleet.broken).toBeLessThan(400 * 0.25);
    expect(fleet.failedRequests).toBe(0);
    expect(local.queue.dead).toEqual([]);
  });

  it("lets a good update reach everyone", async (test) => {
    const { expect } = test;
    const { rollout, events } = await play("good", test);
    expect(rollout).toMatchObject({ status: "COMPLETED", stage: 1 });
    expect(events.map((e) => e.type)).toContain("ADVANCED");
  });
});
