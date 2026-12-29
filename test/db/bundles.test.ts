import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { App } from "aws-cdk-lib";
import { afterAll, beforeAll, expect, it } from "vitest";
import cdkJson from "../../cdk.json" with { type: "json" };
import { StopLineStack } from "../../infra/stack.ts";
import type { Rollout } from "../../src/core/types.ts";
import { deviceKey, sign } from "../../src/handlers/signature.ts";
import { localStore } from "../../src/local/dynamo.ts";
import { devicesIn } from "../support/fixtures.ts";

/**
 * Runs the exact files that would be uploaded to Lambda. The AWS SDK inside them is pointed at
 * DynamoDB Local and at a small stand-in for SQS and Parameter Store.
 */
const SECRET = "bundle-secret";
const out = mkdtempSync(join(tmpdir(), "stopline-"));
const queued: string[] = [];
const standIn = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const target = String(request.headers["x-amz-target"]);
  response.setHeader("content-type", "application/x-amz-json-1.0");
  if (target.endsWith("GetParameter")) {
    response.end(JSON.stringify({ Parameter: { Value: SECRET } }));
  } else if (target.endsWith("SendMessage")) {
    const message: string = JSON.parse(body).MessageBody;
    queued.push(message);
    // The SDK compares this with what it sent.
    const MD5OfMessageBody = createHash("md5").update(message).digest("hex");
    response.end(JSON.stringify({ MessageId: randomUUID(), MD5OfMessageBody }));
  } else {
    response.statusCode = 400;
    response.end("{}");
  }
});

type Handler = (event: object) => Promise<{ statusCode: number; body: string }>;
const handlers: Record<string, Handler> = {};

beforeAll(async () => {
  const table = `bundles-${randomUUID()}`;
  await localStore(table);
  await new Promise<void>((done) => standIn.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "local",
    AWS_SECRET_ACCESS_KEY: "local",
    AWS_ENDPOINT_URL_DYNAMODB: "http://localhost:8123",
    AWS_ENDPOINT_URL_SQS: url,
    AWS_ENDPOINT_URL_SSM: url,
    TABLE_NAME: table,
    QUEUE_URL: `${url}/1/reports`,
    SECRET_NAME: "/stopline/fleet-secret",
  });

  const app = new App({ outdir: out, context: cdkJson.context });
  new StopLineStack(app, "Bundles");
  app.synth();
  // Each bundle is recognised by a string only its own entry point contains.
  const marks = {
    devices: "POST /devices/{deviceId}/check-in",
    operators: "GET /rollouts/{rolloutId}/events",
    reports: "batchItemFailures",
    evaluator: "CloudWatchMetrics",
  };
  for (const folder of readdirSync(out).filter((name) => name.startsWith("asset."))) {
    const file = join(out, folder, "index.mjs");
    const code = readFileSync(file, "utf8");
    const found = Object.entries(marks).filter(([, mark]) => code.includes(mark));
    expect(found).toHaveLength(1);
    handlers[found[0]?.[0] ?? ""] = (await import(pathToFileURL(file).href)).handler;
  }
}, 60_000);

afterAll(() => {
  standIn.close();
  rmSync(out, { recursive: true });
});

const http = (routeKey: string, path: string, over: object) => ({
  routeKey,
  rawPath: path,
  headers: {},
  isBase64Encoded: false,
  requestContext: {
    requestId: "r",
    http: { method: routeKey.split(" ")[0], path },
    authorizer: { iam: { userArn: "arn:aws:iam::1:role/operator" } },
  },
  ...over,
});

it("takes one device through offer, report and evaluation", async () => {
  const { devices, operators, reports, evaluator } = handlers;
  if (!devices || !operators || !reports || !evaluator) throw new Error("A bundle is missing");

  const plan = { fromVersion: "1", toVersion: "2", fleetSize: 2000, models: ["press"] };
  const created = await operators(
    http("POST /rollouts", "/rollouts", { body: JSON.stringify(plan) }),
  );
  expect(created.statusCode).toBe(201);
  const rollout = JSON.parse(created.body) as Rollout;
  const [deviceId = ""] = devicesIn(rollout, 1);

  const send = (action: string, payload: object) => {
    const path = `/devices/${deviceId}/${action}`;
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const signature = sign(deviceKey(SECRET, deviceId), { method: "POST", path, timestamp, body });
    return devices(
      http(`POST /devices/{deviceId}/${action}`, path, {
        pathParameters: { deviceId },
        headers: { "x-device-timestamp": timestamp, "x-device-signature": signature },
        body,
      }),
    );
  };
  const offer = await send("check-in", { model: "press", version: "1", healthy: true });
  expect(JSON.parse(offer.body)).toMatchObject({ action: "INSTALL", version: "2" });
  const report = await send("reports", { rolloutId: rollout.id, outcome: "FAILED" });
  expect(report.statusCode).toBe(202);
  expect(queued).toHaveLength(1);

  const Records = queued.map((body, i) => ({ messageId: `m-${i}`, body }));
  expect(await reports({ Records })).toEqual({ batchItemFailures: [] });
  expect(await evaluator({})).toMatchObject({ action: "HOLD", rolloutId: rollout.id });

  const { id } = rollout;
  const view = await operators(
    http("GET /rollouts/{rolloutId}", `/rollouts/${id}`, { pathParameters: { rolloutId: id } }),
  );
  expect(JSON.parse(view.body).counts).toMatchObject([{ FAILED: 1, OFFERED: 0 }]);
});
