import { Sha256 } from "@aws-crypto/sha256-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { SignatureV4 } from "@smithy/signature-v4";
import { serve, type WebRequest, type WebResponse } from "./web.ts";

type Signer = Pick<SignatureV4, "sign">;

/**
 * Lets the dashboard on this computer use the API in AWS. It signs each request with your own AWS
 * login, so there is no public dashboard, no password and no key in the browser.
 */
export function createProxy(apiUrl: string, signer: Signer, send: typeof fetch = fetch) {
  const api = new URL(apiUrl);
  return async (request: WebRequest): Promise<WebResponse> => {
    if (!/^\/rollouts(\/|$)/.test(request.path)) return { status: 404, body: "{}" };
    const signed = await signer.sign({
      method: request.method,
      protocol: api.protocol,
      hostname: api.hostname,
      path: request.path,
      query: Object.fromEntries(request.query),
      headers: { host: api.host, "content-type": "application/json" },
      ...(request.body ? { body: request.body } : {}),
    });
    const target = new URL(request.path, api);
    target.search = request.query.toString();
    const response = await send(target, {
      method: request.method,
      headers: signed.headers,
      ...(request.body ? { body: request.body } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, body: await response.text() };
  };
}

if (import.meta.main) {
  const apiUrl = process.env.API_URL;
  const region = process.env.AWS_REGION;
  if (!apiUrl || !region) throw new Error("Set API_URL and AWS_REGION first.");
  const signer = new SignatureV4({
    service: "execute-api",
    region,
    credentials: fromNodeProviderChain(),
    sha256: Sha256,
  });
  const { url } = await serve(Number(process.env.PORT ?? 4000), createProxy(apiUrl, signer));
  console.log(`Dashboard for ${apiUrl}\n${url}`);
}
