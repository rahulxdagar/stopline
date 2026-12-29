import { beforeEach, describe, expect, it } from "vitest";
import { type Attempt, type AttemptState, emptyCounts, sumCounts } from "../../src/core/types.ts";
import { applyReport, checkIn } from "../../src/service/devices.ts";
import { changeRollout, Refused } from "../../src/service/operators.ts";
import { SUPERVISION_MS, supervise } from "../../src/service/supervise.ts";
import type { Store } from "../../src/store/store.ts";
import { attemptFor, devicesIn, minutes, seconds, start, T0 } from "./fixtures.ts";

/** Both stores must pass all of this, so results from simulations carry over to DynamoDB. */
export function storeContract(name: string, open: () => Promise<Store>): void {
  describe(name, () => {
    let store: Store;
    beforeEach(async () => {
      store = await open();
    });

    const device = (deviceId: string, version = "1.0.0", healthy = true) => ({
      deviceId,
      model: "press",
      version,
      healthy,
    });
    const totals = async (id: string) => sumCounts(await store.counts(id));

    /** The running totals must always equal a recount of the devices themselves. */
    const recount = async (id: string) => {
      const counts = emptyCounts();
      let cursor: string | undefined;
      do {
        const page = await store.listAttempts(id, cursor);
        for (const attempt of page.attempts) counts[attempt.state] += 1;
        cursor = page.cursor;
      } while (cursor);
      return counts;
    };

    it("follows one rollout at a time", async () => {
      await start(store, "r-1");
      await expect(start(store, "r-2")).rejects.toThrow(Refused);
      await changeRollout(store, "r-1", { action: "halt", reason: "test" }, "tester", T0);
      await start(store, "r-2");
      expect((await store.currentRollout())?.id).toBe("r-2");
      expect((await store.listRollouts()).map((r) => r.id)).toHaveLength(2);
    });

    it("offers the update only to devices in the current stage", async () => {
      const rollout = await start(store, "r-1");
      const [inside = ""] = devicesIn(rollout, 1);
      const [outside = ""] = devicesIn(rollout, 1, false);
      expect(await checkIn(store, device(inside), T0)).toMatchObject({ action: "INSTALL" });
      expect(await checkIn(store, device(outside), T0)).toEqual({ action: "NONE" });
      expect(await totals("r-1")).toMatchObject({ OFFERED: 1 });
    });

    it("counts a device once when it asks many times at once", async () => {
      const rollout = await start(store, "r-1");
      const [id = ""] = devicesIn(rollout, 1);
      const answers = await Promise.all(
        Array.from({ length: 10 }, () => checkIn(store, device(id), T0)),
      );
      expect(new Set(answers.map((a) => a.action))).toEqual(new Set(["INSTALL"]));
      expect(await totals("r-1")).toEqual({ ...emptyCounts(), OFFERED: 1 });
    });

    it("counts a report once when the queue delivers it many times", async () => {
      const rollout = await start(store, "r-1");
      const [id = ""] = devicesIn(rollout, 1);
      await checkIn(store, device(id), T0);
      const report = {
        rolloutId: "r-1",
        deviceId: id,
        outcome: "FAILED",
        reason: "disk full",
        receivedAt: T0 + seconds(30),
      } as const;
      await Promise.all(Array.from({ length: 10 }, () => applyReport(store, report)));
      expect(await totals("r-1")).toEqual({ ...emptyCounts(), FAILED: 1 });
    });

    it("lets one of two simultaneous writers win and changes the counts once", async () => {
      const rollout = await start(store, "r-1");
      const before = attemptFor(rollout);
      await store.createAttempt(before);
      const to = (state: AttemptState): Attempt => {
        const { deadline: _deadline, ...rest } = before;
        return { ...rest, state, rev: 2 };
      };
      const won = await Promise.all([
        store.replaceAttempt(before, to("FAILED")),
        store.replaceAttempt(before, to("HEALTHY")),
      ]);
      expect(won.filter(Boolean)).toHaveLength(1);
      expect(await totals("r-1")).toEqual(await recount("r-1"));
    });

    it("ignores reports about devices and rollouts it does not know", async () => {
      await start(store, "r-1");
      const report = { deviceId: "ghost", outcome: "INSTALLED", receivedAt: T0 } as const;
      await applyReport(store, { ...report, rolloutId: "r-1" });
      await applyReport(store, { ...report, rolloutId: "r-9" });
      expect(await totals("r-1")).toEqual(emptyCounts());
    });

    it("marks silent devices, halts, and tells updated devices to roll back", async () => {
      const rollout = await start(store, "r-1");
      const ids = devicesIn(rollout, 60);
      await Promise.all(ids.map((id) => checkIn(store, device(id), T0)));
      // Five install and survive. The other 55 are never heard from again.
      for (const deviceId of ids.slice(0, 5)) {
        const receivedAt = T0 + seconds(60);
        await applyReport(store, { rolloutId: "r-1", deviceId, outcome: "INSTALLED", receivedAt });
      }
      // The evaluator runs every minute, as in production.
      let outcome = await supervise(store, T0);
      for (let t = 1; t <= 16 && outcome.action === "HOLD"; t++) {
        outcome = await supervise(store, T0 + minutes(t));
      }
      expect(outcome).toMatchObject({ action: "HALT" });
      expect(await totals("r-1")).toEqual({ ...emptyCounts(), INSTALLED: 5, SILENT: 55 });
      expect(await totals("r-1")).toEqual(await recount("r-1"));

      const [survivor = ""] = ids;
      const now = T0 + minutes(20);
      expect(await checkIn(store, device(survivor, "1.1.0"), now)).toEqual({
        action: "ROLL_BACK",
        rolloutId: "r-1",
        version: "1.0.0",
      });
      await checkIn(store, device(survivor), now + minutes(1));
      await checkIn(store, device(survivor), now + minutes(6));
      expect((await store.counts("r-1")).reduce((n, r) => n + r.rolledBack, 0)).toBe(1);
      expect((await store.events("r-1")).map((e) => e.type)).toEqual(["CREATED", "HALTED"]);
    });

    it("widens an unclear stage and then reaches devices it did not reach before", async () => {
      const rollout = await start(store, "r-1");
      const ids = devicesIn(rollout, 100);
      await Promise.all(ids.map((id) => checkIn(store, device(id), T0)));
      const receivedAt = T0 + seconds(60);
      await Promise.all(
        ids.map((deviceId, i) =>
          applyReport(store, {
            rolloutId: "r-1",
            deviceId,
            outcome: i < 5 ? "FAILED" : "INSTALLED",
            receivedAt,
          }),
        ),
      );
      const soaked = T0 + minutes(12);
      await Promise.all(ids.slice(5).map((id) => checkIn(store, device(id, "1.1.0"), soaked)));
      await store.extendSupervision("r-1", T0 + minutes(40), T0);

      expect(await supervise(store, T0 + minutes(31))).toMatchObject({ action: "WIDEN" });
      expect(await store.getRollout("r-1")).toMatchObject({ stage: 0, reach: 10, widened: 1 });
      const more = devicesIn(rollout, 1, false, 10);
      expect(await checkIn(store, device(more[0] ?? ""), T0 + minutes(32))).toMatchObject({
        action: "INSTALL",
      });
    });

    it("stops offering when the evaluator stops running", async () => {
      const rollout = await start(store, "r-1");
      const [first = "", second = "", third = ""] = devicesIn(rollout, 3);
      const lapsed = T0 + SUPERVISION_MS;
      expect(await checkIn(store, device(first), lapsed - 1)).toMatchObject({ action: "INSTALL" });
      expect(await checkIn(store, device(second), lapsed)).toEqual({ action: "NONE" });
      await supervise(store, lapsed + minutes(5));
      const resumed = await checkIn(store, device(third), lapsed + minutes(6));
      expect(resumed).toMatchObject({ action: "INSTALL" });
    });

    it("does not blame devices for silence it caused by pausing", async () => {
      const rollout = await start(store, "r-1");
      const ids = devicesIn(rollout, 40);
      await Promise.all(ids.map((id) => checkIn(store, device(id), T0)));
      await changeRollout(store, "r-1", { action: "pause", reason: "lunch" }, "tester", T0);
      const later = T0 + minutes(60);
      await supervise(store, later);
      await changeRollout(store, "r-1", { action: "resume", reason: "back" }, "tester", later);
      const outcome = await supervise(store, later + minutes(1));
      expect(outcome).toMatchObject({ action: "HOLD", swept: 0 });
      expect(await totals("r-1")).toMatchObject({ OFFERED: 40, SILENT: 0 });
    });

    it("refuses a change based on an outdated view, but never refuses a halt", async () => {
      const { revision } = await start(store, "r-1");
      const act = (action: "pause" | "resume" | "halt", expectedRevision: number) =>
        changeRollout(store, "r-1", { action, reason: "test", expectedRevision }, "tester", T0);
      await act("pause", revision);
      await expect(act("resume", revision)).rejects.toMatchObject({ status: 409 });
      expect(await act("halt", revision)).toMatchObject({ status: "HALTED" });
      expect(await act("halt", revision)).toMatchObject({ status: "HALTED" });
    });

    it("keeps a halt that lands while the evaluator is extending supervision", async () => {
      const rollout = await start(store, "r-1");
      await changeRollout(store, "r-1", { action: "halt", reason: "smoke" }, "tester", T0);
      await store.extendSupervision("r-1", T0 + minutes(9), rollout.sweepFrom);
      expect(await store.getRollout("r-1")).toMatchObject({ status: "HALTED", stage: 0 });
    });

    it("lets exactly one of ten simultaneous operators win", async () => {
      const { revision } = await start(store, "r-1");
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) =>
          changeRollout(
            store,
            "r-1",
            { action: "pause", reason: "test", expectedRevision: revision },
            `operator-${i}`,
            T0,
          ),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await store.events("r-1")).toHaveLength(2);
    });
  });
}
