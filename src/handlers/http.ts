import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import type { z } from "zod";
import { Refused } from "../service/operators.ts";

export type HttpEvent = APIGatewayProxyEventV2;
export type HttpResult = APIGatewayProxyStructuredResultV2;

export const json = (statusCode: number, body: unknown): HttpResult => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

export const rawBody = (event: HttpEvent): string =>
  event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString() : (event.body ?? "");

export function parseBody<T>(schema: z.ZodType<T>, body: string): T {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Refused(400, "The body is not valid JSON.");
  }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new Refused(
    400,
    "The request is not valid.",
    result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`),
  );
}

/** Turns refusals into clear answers and everything else into a logged 500 that leaks nothing. */
export async function respond(
  event: HttpEvent,
  handle: () => Promise<HttpResult>,
): Promise<HttpResult> {
  try {
    return await handle();
  } catch (error) {
    if (error instanceof Refused) {
      return json(error.status, { error: error.message, details: error.details });
    }
    log("error", "Request failed", {
      route: event.routeKey,
      requestId: event.requestContext.requestId,
      error: error instanceof Error ? error.stack : String(error),
    });
    return json(500, { error: "Something went wrong.", requestId: event.requestContext.requestId });
  }
}

export function log(level: "info" | "error", message: string, data: object = {}): void {
  console.log(JSON.stringify({ level, message, ...data }));
}
