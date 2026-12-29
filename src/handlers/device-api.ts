import { z } from "zod";
import { checkIn, type Report } from "../service/devices.ts";
import type { Store } from "../store/store.ts";
import { type HttpEvent, type HttpResult, json, parseBody, rawBody, respond } from "./http.ts";
import { deviceKey, isAuthentic } from "./signature.ts";

export const CHECK_IN_SECONDS = 300;

/** Ids become part of table keys, so the separator "#" must never get in. */
export const idSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "Use letters, digits, . _ -");

const checkInSchema = z.object({ model: idSchema, version: idSchema, healthy: z.boolean() });

const reportSchema = z.object({
  rolloutId: idSchema,
  outcome: z.enum(["INSTALLED", "FAILED"]),
  reason: z.string().max(200).optional(),
});

export interface DeviceApiDeps {
  store: Store;
  sendReport: (report: Report) => Promise<void>;
  fleetSecret: () => Promise<string>;
  now: () => number;
}

export function createDeviceApi(deps: DeviceApiDeps) {
  return (event: HttpEvent): Promise<HttpResult> =>
    respond(event, async () => {
      const deviceId = event.pathParameters?.deviceId ?? "";
      const body = rawBody(event);
      const now = deps.now();

      const known =
        idSchema.safeParse(deviceId).success &&
        isAuthentic(
          deviceKey(await deps.fleetSecret(), deviceId),
          {
            method: event.requestContext.http.method,
            path: event.rawPath,
            timestamp: event.headers["x-device-timestamp"] ?? "",
            body,
          },
          event.headers["x-device-signature"] ?? "",
          now,
        );
      if (!known) return json(401, { error: "Not signed by this device." });

      if (event.routeKey === "POST /devices/{deviceId}/check-in") {
        const instruction = await checkIn(
          deps.store,
          { deviceId, ...parseBody(checkInSchema, body) },
          now,
        );
        return json(200, { ...instruction, checkInAgainInSeconds: CHECK_IN_SECONDS });
      }
      if (event.routeKey === "POST /devices/{deviceId}/reports") {
        // Queued rather than handled here: when an update goes wrong, thousands arrive at once.
        await deps.sendReport({ deviceId, ...parseBody(reportSchema, body), receivedAt: now });
        return json(202, { accepted: true });
      }
      return json(404, { error: "No such route." });
    });
}
