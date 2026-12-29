import { randomBytes } from "node:crypto";
import { z } from "zod";
import { defaultPolicy } from "../core/policy.ts";
import { changeRollout, Refused, startRollout } from "../service/operators.ts";
import type { Store } from "../store/store.ts";
import { idSchema } from "./device-api.ts";
import { type HttpEvent, type HttpResult, json, parseBody, rawBody, respond } from "./http.ts";

const rate = z.number().gt(0).lt(1);
const duration = z
  .number()
  .int()
  .min(1)
  .max(7 * 24 * 3600);

const policySchema = z.strictObject({
  stages: z.array(z.number().gt(0).max(100)).min(1).max(10),
  expectedFailureRate: rate,
  unacceptableFailureRate: rate,
  falseHaltRisk: rate,
  missedFaultRisk: rate,
  installWindowSeconds: duration,
  soakSeconds: duration,
  silenceGraceSeconds: duration,
  minStageSeconds: duration,
  maxStageSeconds: duration,
});

const newRolloutSchema = z
  .strictObject({
    fromVersion: idSchema,
    toVersion: idSchema,
    fleetSize: z.number().int().min(1).max(1_000_000),
    models: z.array(idSchema).min(1).max(20),
    policy: policySchema.partial().optional(),
  })
  .refine((r) => r.fromVersion !== r.toVersion, "The two versions are the same.");

const actionSchema = z.strictObject({
  action: z.enum(["pause", "resume", "halt"]),
  reason: z.string().trim().min(3).max(300),
  expectedRevision: z.number().int().optional(),
});

export interface OperatorApiDeps {
  store: Store;
  now: () => number;
}

/** API Gateway has already checked the caller's AWS signature, so this name can be trusted. */
function callerOf(event: HttpEvent): string {
  const context = event.requestContext as { authorizer?: { iam?: { userArn?: string } } };
  const arn = context.authorizer?.iam?.userArn;
  if (!arn) throw new Error("Operator route reached without a verified caller");
  return arn;
}

export function createOperatorApi({ store, now }: OperatorApiDeps) {
  const mustFind = async (id: string) => {
    const rollout = idSchema.safeParse(id).success ? await store.getRollout(id) : null;
    if (!rollout) throw new Refused(404, "No such rollout.");
    return rollout;
  };

  return (event: HttpEvent): Promise<HttpResult> =>
    respond(event, async () => {
      const id = event.pathParameters?.rolloutId ?? "";
      switch (event.routeKey) {
        case "POST /rollouts": {
          const { policy, ...input } = parseBody(newRolloutSchema, rawBody(event));
          const day = new Date(now()).toISOString().slice(0, 10);
          const given = Object.fromEntries(
            Object.entries(policy ?? {}).filter(([, value]) => value !== undefined),
          );
          const rollout = await startRollout(
            store,
            {
              ...input,
              id: `${day}-${randomBytes(3).toString("hex")}`,
              policy: { ...defaultPolicy, ...given },
            },
            callerOf(event),
            now(),
          );
          return json(201, rollout);
        }
        case "GET /rollouts":
          return json(200, { rollouts: await store.listRollouts() });
        case "GET /rollouts/{rolloutId}": {
          const [rollout, counts] = await Promise.all([mustFind(id), store.counts(id)]);
          return json(200, { rollout, counts });
        }
        case "GET /rollouts/{rolloutId}/events":
          await mustFind(id);
          return json(200, { events: await store.events(id) });
        case "GET /rollouts/{rolloutId}/devices": {
          await mustFind(id);
          const cursor = event.queryStringParameters?.cursor;
          if (cursor !== undefined && !idSchema.safeParse(cursor).success) {
            throw new Refused(400, "That cursor is not valid.");
          }
          return json(200, await store.listAttempts(id, cursor));
        }
        case "POST /rollouts/{rolloutId}/actions": {
          await mustFind(id);
          const request = parseBody(actionSchema, rawBody(event));
          return json(200, await changeRollout(store, id, request, callerOf(event), now()));
        }
        default:
          return json(404, { error: "No such route." });
      }
    });
}
