import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";

export interface WebRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
}

export interface WebResponse {
  status: number;
  body: string;
  type?: string;
}

const DASHBOARD = join(import.meta.dirname, "../../dashboard");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
const MAX_BODY = 64 * 1024;

/** Serves the dashboard and passes every other request on. Only reachable from this computer. */
export async function serve(
  port: number,
  handle: (request: WebRequest) => Promise<WebResponse>,
): Promise<{ url: string; server: Server }> {
  const server = createServer(async (incoming, outgoing) => {
    try {
      send(outgoing, await answer(incoming, handle));
    } catch (error) {
      console.error(error);
      send(outgoing, { status: 500, body: '{"error":"Something went wrong."}' });
    }
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  return { url: `http://localhost:${actual}`, server };
}

async function answer(
  incoming: IncomingMessage,
  handle: (request: WebRequest) => Promise<WebResponse>,
): Promise<WebResponse> {
  // Other websites must not be able to use this server through the browser. Checking the host stops
  // rebinding tricks, and insisting on JSON makes browsers ask permission first, which we never give.
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(incoming.headers.host ?? "")) {
    return { status: 403, body: '{"error":"Use localhost."}' };
  }
  const method = incoming.method ?? "GET";
  if (method !== "GET" && !incoming.headers["content-type"]?.startsWith("application/json")) {
    return { status: 415, body: '{"error":"Send JSON."}' };
  }
  const url = new URL(incoming.url ?? "/", "http://localhost");
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  if (method === "GET" && /^[a-z-]+\.(html|js|css)$/.test(file)) {
    const body = await readFile(join(DASHBOARD, file), "utf8").catch(() => null);
    if (body === null) return { status: 404, body: '{"error":"Not found."}' };
    return { status: 200, body, type: TYPES[extname(file)] ?? "text/plain" };
  }

  let body = "";
  for await (const chunk of incoming) {
    body += chunk;
    if (body.length > MAX_BODY) return { status: 413, body: '{"error":"Too large."}' };
  }
  const headers = Object.fromEntries(
    Object.entries(incoming.headers).map(([name, value]) => [name, String(value)]),
  );
  return handle({ method, path: url.pathname, query: url.searchParams, headers, body });
}

function send(outgoing: ServerResponse, { status, body, type }: WebResponse): void {
  outgoing.writeHead(status, {
    "content-type": type ?? "application/json",
    "cache-control": "no-store",
  });
  outgoing.end(body);
}
