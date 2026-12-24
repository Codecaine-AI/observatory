import { Effect } from "effect";

import type { FetchLike } from "./liveness";
import type { ResolvedRegistryProject } from "./registry";
import { foreign } from "./run";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function filteredHeaders(input: Headers): Headers {
  const output = new Headers();
  for (const [name, value] of input) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      // Set-Cookie comes once for each cookie: append keeps them all.
      output.append(name, value);
    }
  }
  return output;
}

/**
 * Sends a kernel request to the project's harness and returns its answer with
 * the hop-by-hop headers removed. It fails with a ForeignFailure when the
 * harness cannot be reached.
 */
export const proxyKernelRequest = Effect.fn("proxyKernelRequest")(function* (
  request: Request,
  project: ResolvedRegistryProject,
  wildcardPath: string,
  fetchImpl: FetchLike = globalThis.fetch,
) {
  const baseUrl = project.readApiBaseUrl;
  if (!baseUrl) {
    return Response.json({ live: false }, { status: 503 });
  }

  const incomingUrl = new URL(request.url);
  const method = request.method.toUpperCase();
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : yield* Effect.tryPromise({ try: () => request.arrayBuffer(), catch: foreign("kernel request body") });
  const makeTarget = (prefix: string): URL => {
    const target = new URL(baseUrl);
    const configuredPrefix = target.pathname.replace(/\/+$/, "");
    target.pathname = `${configuredPrefix}${prefix}/${wildcardPath}`;
    target.search = incomingUrl.search;
    return target;
  };
  const requestUpstream = (target: URL) =>
    Effect.tryPromise({
      try: () =>
        fetchImpl(target, {
          method,
          headers: filteredHeaders(request.headers),
          redirect: "manual",
          ...(body === undefined ? {} : { body }),
        }),
      catch: foreign("kernel upstream"),
    });

  let response = yield* requestUpstream(makeTarget("/kernel"));
  // Canvas's current Elysia harness mounts its standard and app-specific
  // kernel APIs at /api/agent/kernel. Retry that legacy host prefix only for
  // an unmatched route, never for a real JSON 404 from a mounted handler.
  if (response.status === 404) {
    const unmatched = response.clone();
    const text = yield* Effect.tryPromise({ try: () => unmatched.text(), catch: foreign("kernel upstream body") });
    if (text === "NOT_FOUND") response = yield* requestUpstream(makeTarget("/api/agent/kernel"));
  }

  const headers = filteredHeaders(response.headers);
  // fetch has decoded the body, so its encoding header no longer describes it.
  headers.delete("content-encoding");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});
