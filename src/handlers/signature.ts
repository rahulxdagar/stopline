import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Every device has its own key, derived from one fleet secret, so there is no table of keys to
 * leak and a key taken from one device cannot speak for another.
 */
export const deviceKey = (fleetSecret: string, deviceId: string): Buffer =>
  createHmac("sha256", fleetSecret).update(deviceId).digest();

export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface SignedRequest {
  method: string;
  path: string;
  timestamp: string;
  body: string;
}

export function sign(key: Buffer, request: SignedRequest): string {
  const bodyHash = createHash("sha256").update(request.body).digest("hex");
  const text = [request.method, request.path, request.timestamp, bodyHash].join("\n");
  return createHmac("sha256", key).update(text).digest("hex");
}

/** An old request can be replayed for five minutes, which is harmless: repeats change nothing. */
export function isAuthentic(
  key: Buffer,
  request: SignedRequest,
  signature: string,
  now: number,
): boolean {
  if (!/^\d{1,15}$/.test(request.timestamp)) return false;
  if (Math.abs(now - Number(request.timestamp)) > MAX_CLOCK_SKEW_MS) return false;
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(sign(key, request), "hex"));
}
