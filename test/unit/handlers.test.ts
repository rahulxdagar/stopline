import type { SQSEvent } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Rollout } from "../../src/core/types.ts";
import { createDeviceApi } from "../../src/handlers/device-api.ts";
import { createEvaluator } from "../../src/handlers/evaluator.ts";
import type { HttpEvent } from "../../src/handlers/http.ts";
import { createOperatorApi } from "../../src/handlers/operator-api.ts";
import { createReportWorker } from "../../src/handlers/reports.ts";
import { deviceKey, sign } from "../../src/handlers/signature.ts";
import { createProxy } from "../../src/local/proxy.ts";
import type { Report } from "../../src/service/devices.ts";
import { MemoryStore } from "../../src/store/memory.ts";
import { devicesIn, minutes, start, T0 } from "../support/fixtures.ts";

const SECRET = "fleet-secret";
let store: MemoryStore;
let sent: Report[];
beforeEach(() => {
  store = new MemoryStore();
  sent = [];
});

const event = (routeKey: string, path: string, over: object = {}): HttpEvent => {
  const [method = ""] = routeKey.split(" ");
  return {
    routeKey,
    rawPath: path,
    headers: {},
    isBase64Encoded: false,
    requestContext: {
      requestId: "req-1",
      http: { method, path },
      authorizer: { iam: { userArn: "arn:aws:iam::1:role/operator" } },
    },
    ...over,
  } as unknown as HttpEvent;
};
const bodyOf = (result: { body?: string | undefined }) => JSON.parse(result.body ?? "null");

describe("device API", () => {
  const api = () =>
    createDeviceApi({
      store,
      sendReport: async (report) => void sent.push(report),
      fleetSecret: async () => SECRET,
      now: () => T0,
    });

  const signedBy = (signer: string, target: string, action: string, payload: object, at = T0) => {
    const path = `/devices/${target}/${action}`;
    const body = JSON.stringify(payload);
    const signature = sign(deviceKey(SECRET, signer), {
      method: "POST",
      path,
      timestamp: String(at),
      body,
    });
    return event(`POST /devices/{deviceId}/${action}`, path, {
      pathParameters: { deviceId: target },
      headers: { "x-device-timestamp": String(at), "x-device-signature": signature },
      body,
    });
  };
  const hello = { model: "press", version: "1.0.0", healthy: true };

  it("answers a signed check-in", async () => {
    const [id = ""] = devicesIn(await start(store, "r-1"), 1);
    const result = await api()(signedBy(id, id, "check-in", hello));
    expect(result.statusCode).toBe(200);
    expect(bodyOf(result)).toMatchObject({ action: "INSTALL", version: "1.1.0" });
  });

  it("rejects one device speaking for another, changed bodies and old requests", async () => {
    const impostor = signedBy("device-1", "device-2", "check-in", hello);
    const old = signedBy("device-1", "device-1", "check-in", hello, T0 - minutes(6));
    const changed = signedBy("device-1", "device-1", "check-in", hello);
    changed.body = JSON.stringify({ ...hello, healthy: false });
    const unsigned = signedBy("device-1", "device-1", "check-in", hello);
    unsigned.headers = {};
    for (const request of [impostor, old, changed, unsigned]) {
      expect((await api()(request)).statusCode).toBe(401);
    }
  });

  it("does not let an id smuggle in a key separator", async () => {
    const result = await api()(signedBy("a#b", "a#b", "check-in", hello));
    expect(result.statusCode).toBe(401);
  });

  it("queues reports with the server's own time", async () => {
    const report = { rolloutId: "r-1", outcome: "INSTALLED", receivedAt: 1 };
    const result = await api()(signedBy("device-1", "device-1", "reports", report));
    expect(result.statusCode).toBe(202);
    expect(sent).toEqual([
      { deviceId: "device-1", rolloutId: "r-1", outcome: "INSTALLED", receivedAt: T0 },
    ]);
  });
});

describe("operator API", () => {
  const api = () => createOperatorApi({ store, now: () => T0 });
  const create = (body: object) =>
    api()(event("POST /rollouts", "/rollouts", { body: JSON.stringify(body) }));
  const plan = { fromVersion: "1.0.0", toVersion: "1.1.0", fleetSize: 2000, models: ["press"] };

  it("starts a rollout and records who did it", async () => {
    const result = await create(plan);
    expect(result.statusCode).toBe(201);
    expect(bodyOf(result)).toMatchObject({
      status: "RUNNING",
      createdBy: "arn:aws:iam::1:role/operator",
    });
  });

  it("explains why an unsafe plan is refused", async () => {
    const result = await create({ ...plan, fleetSize: 200 });
    expect(result.statusCode).toBe(400);
    expect(bodyOf(result).details[0]).toContain("Use a larger stage");
  });

  it("refuses unknown fields, bad JSON, and a second open rollout", async () => {
    expect((await create({ ...plan, stagse: [1] })).statusCode).toBe(400);
    const broken = event("POST /rollouts", "/rollouts", { body: "{" });
    expect((await api()(broken)).statusCode).toBe(400);
    expect((await create(plan)).statusCode).toBe(201);
    expect((await create(plan)).statusCode).toBe(409);
  });

  it("halts with a reason, and answers 404 for rollouts that do not exist", async () => {
    const rollout = bodyOf(await create(plan)) as Rollout;
    const act = (rolloutId: string) =>
      api()(
        event("POST /rollouts/{rolloutId}/actions", `/rollouts/${rolloutId}/actions`, {
          pathParameters: { rolloutId },
          body: JSON.stringify({ action: "halt", reason: "Smoke in hall 3" }),
        }),
      );
    expect(bodyOf(await act(rollout.id))).toMatchObject({ status: "HALTED" });
    expect((await act("nope")).statusCode).toBe(404);
    expect((await store.events(rollout.id)).at(-1)).toMatchObject({ reason: "Smoke in hall 3" });
  });

  it("hides internal errors but logs them", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    store.listRollouts = async () => {
      throw new Error("table on fire");
    };
    const result = await api()(event("GET /rollouts", "/rollouts"));
    expect(result.statusCode).toBe(500);
    expect(result.body).not.toContain("fire");
    expect(logged.mock.calls.join()).toContain("table on fire");
    logged.mockRestore();
  });
});

describe("report worker", () => {
  it("sends back only the messages that failed", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const [id = ""] = devicesIn(await start(store, "r-1"), 1);
    const good = { rolloutId: "r-1", deviceId: id, outcome: "INSTALLED", receivedAt: T0 };
    const Records = [
      { messageId: "good", body: JSON.stringify(good) },
      { messageId: "bad", body: "not json" },
    ];
    const result = await createReportWorker(store)({ Records } as SQSEvent);
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: "bad" }] });
    logged.mockRestore();
  });
});

describe("evaluator", () => {
  it("writes its result as CloudWatch metrics", async () => {
    await start(store, "r-1");
    const lines: string[] = [];
    await createEvaluator(
      store,
      () => T0 + minutes(1),
      (line) => lines.push(line),
    )();
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      Evaluated: 1,
      NeedsAttention: 0,
      action: "HOLD",
      _aws: { CloudWatchMetrics: [{ Namespace: "StopLine" }] },
    });
  });
});

describe("dashboard proxy", () => {
  it("signs rollout requests for AWS and forwards nothing else", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const proxy = createProxy(
      "https://abc.execute-api.us-east-2.amazonaws.com",
      {
        sign: async (request: object) => ({
          ...request,
          headers: { authorization: "AWS4-HMAC-SHA256 test" },
        }),
      } as never,
      (async (url: URL, init: { headers: Record<string, string> }) => {
        calls.push({ url: String(url), headers: init.headers });
        return new Response("{}");
      }) as never,
    );
    const request = {
      method: "GET",
      query: new URLSearchParams("cursor=d-1"),
      headers: {},
      body: "",
    };
    await proxy({ ...request, path: "/rollouts/r-1/devices" });
    expect((await proxy({ ...request, path: "/devices/d-1/check-in" })).status).toBe(404);
    expect(calls).toEqual([
      {
        url: "https://abc.execute-api.us-east-2.amazonaws.com/rollouts/r-1/devices?cursor=d-1",
        headers: { authorization: "AWS4-HMAC-SHA256 test" },
      },
    ]);
  });
});
