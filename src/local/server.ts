import { randomUUID } from "node:crypto";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import { createDeviceApi } from "../handlers/device-api.ts";
import { createEvaluator } from "../handlers/evaluator.ts";
import type { HttpEvent } from "../handlers/http.ts";
import { createOperatorApi } from "../handlers/operator-api.ts";
import { createReportWorker } from "../handlers/reports.ts";
import type { Outcome } from "../service/supervise.ts";
import { MemoryStore } from "../store/memory.ts";
import type { Store } from "../store/store.ts";
import { serve } from "./web.ts";

const ROUTES = [
  "POST /devices/{deviceId}/check-in",
  "POST /devices/{deviceId}/reports",
  "POST /rollouts",
  "GET /rollouts",
  "GET /rollouts/{rolloutId}",
  "GET /rollouts/{rolloutId}/events",
  "GET /rollouts/{rolloutId}/devices",
  "POST /rollouts/{rolloutId}/actions",
].map((routeKey) => {
  const [method = "", path = ""] = routeKey.split(" ");
  const pattern = path.replaceAll(/\{(\w+)\}/g, "(?<$1>[^/]+)");
  return { routeKey, method, pattern: new RegExp(`^${pattern}$`) };
});

export interface LocalOptions {
  store: Store;
  port: number;
  fleetSecret: string;
  evaluateEveryMs: number;
  checkInSeconds: number;
  onEvaluated?: (outcome: Outcome) => void;
}

/** The same handlers that run in Lambda, behind a stand-in for API Gateway, SQS and the schedule. */
export async function startLocal(options: LocalOptions) {
  const { store, fleetSecret } = options;
  const queue = new LocalQueue(createReportWorker(store));
  const devices = createDeviceApi({
    store,
    sendReport: async (report) => queue.send(JSON.stringify(report)),
    fleetSecret: async () => fleetSecret,
    now: Date.now,
    checkInSeconds: options.checkInSeconds,
  });
  const operators = createOperatorApi({ store, now: Date.now });
  const evaluate = createEvaluator(store, Date.now, () => {});

  const { url, server } = await serve(options.port, async (request) => {
    for (const { routeKey, method, pattern } of ROUTES) {
      const match = method === request.method && pattern.exec(request.path);
      if (!match) continue;
      const event = {
        routeKey,
        rawPath: request.path,
        headers: request.headers,
        pathParameters: { ...match.groups },
        queryStringParameters: Object.fromEntries(request.query),
        body: request.body,
        isBase64Encoded: false,
        requestContext: {
          requestId: randomUUID(),
          http: { method, path: request.path },
          authorizer: { iam: { userArn: "you, on this computer" } },
        },
      } as unknown as HttpEvent;
      const result = await (routeKey.includes("/devices/{") ? devices : operators)(event);
      return { status: result.statusCode ?? 200, body: result.body ?? "" };
    }
    return { status: 404, body: '{"error":"No such route."}' };
  });

  let evaluating = false;
  const timer = setInterval(async () => {
    if (evaluating) return;
    evaluating = true;
    try {
      const outcome = await evaluate();
      options.onEvaluated?.(outcome);
    } catch (error) {
      console.error("Evaluation failed", error);
    } finally {
      evaluating = false;
    }
  }, options.evaluateEveryMs);

  return {
    url,
    queue,
    close: async () => {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

/** As unhelpful as the real one: messages arrive late, out of order, and now and then twice. */
export class LocalQueue {
  readonly dead: string[] = [];
  readonly #work: ReturnType<typeof createReportWorker>;

  constructor(work: ReturnType<typeof createReportWorker>) {
    this.#work = work;
  }

  send(body: string, tries = 1): void {
    const deliver = async () => {
      const messageId = randomUUID();
      const Records = [{ messageId, body } as SQSRecord];
      const { batchItemFailures } = await this.#work({ Records } as SQSEvent);
      if (batchItemFailures.length === 0) return;
      if (tries < 5) this.send(body, tries + 1);
      else this.dead.push(body);
    };
    const copies = Math.random() < 0.05 ? 2 : 1;
    for (let i = 0; i < copies; i++) setTimeout(deliver, Math.random() * 500);
  }
}

if (import.meta.main) {
  const { url } = await startLocal({
    store: new MemoryStore(),
    port: Number(process.env.PORT ?? 4000),
    fleetSecret: process.env.FLEET_SECRET ?? "local-only",
    evaluateEveryMs: 1000,
    checkInSeconds: 5,
  });
  console.log(`StopLine is running at ${url}`);
}
