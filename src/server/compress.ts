import { promisify } from "node:util";
import { gzip } from "node:zlib";

/** A smaller body gains nothing: it fits in one packet either way. */
const MIN_BYTES = 1024;

// The callback form: it compresses on a worker thread, so a large tree does not hold up other requests.
const gzipAsync = promisify(gzip);

/** True when the Accept-Encoding header names gzip, and not with `q=0`, which refuses it. */
export function acceptsGzip(header: string | null): boolean {
  return (header ?? "").split(",").some((entry) => {
    const [name, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    return name === "gzip" && !params.some((param) => /^q=0(\.0*)?$/.test(param));
  });
}

/**
 * The gzip form of a JSON answer, as an Elysia `mapResponse` hook. It takes
 * only a plain object or array with status 200, and leaves every other answer
 * to Elysia: a Response (a kernel blob), a stream, or an error.
 */
export async function gzipJson({
  responseValue,
  request,
  set,
}: {
  responseValue: unknown;
  request: Request;
  set: { status?: number | string };
}): Promise<Response | undefined> {
  if (set.status !== undefined && set.status !== 200) return undefined;
  const type = responseValue?.constructor;
  if (type !== Object && type !== Array) return undefined;
  // Response.json is what Elysia answers, so the body and the content type stay the same.
  const plain = Response.json(responseValue);
  const { headers } = plain;
  headers.set("vary", "Accept-Encoding");
  const body = await plain.arrayBuffer();
  if (body.byteLength < MIN_BYTES || !acceptsGzip(request.headers.get("accept-encoding"))) return new Response(body, { headers });
  headers.set("content-encoding", "gzip");
  return new Response(await gzipAsync(body), { headers });
}
