import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import plugin, { pickEncoding } from "../server";
import {
  loadPumpModule,
  pumpChunkFile,
  pumpChunkUrl,
  setPumpModuleLoader,
  symbolFontHash,
} from "./pump-chunk";

const root = join(import.meta.dirname, "..");

interface RegisteredRoute {
  method: string;
  path: string;
  auth: string;
  handler: (c: {
    req: {
      header: (name: string) => string | undefined;
      query?: (name: string) => string | undefined;
      url?: string;
    };
  }) => Response | Promise<Response>;
}

async function loadHttpRoutes(): Promise<RegisteredRoute[]> {
  const routes: RegisteredRoute[] = [];
  const bb = {
    http: {
      route(
        method: string,
        routePath: string,
        handler: RegisteredRoute["handler"],
        opts?: { auth?: string },
      ) {
        routes.push({
          method: method.toUpperCase(),
          path: routePath,
          auth: opts?.auth ?? "local",
          handler,
        });
      },
    },
    settings: { define: () => ({ get: async () => ({}) }) },
    realtime: { publish: () => {} },
    rpc: { register: () => {} },
    storage: { kv: { get: async () => undefined, set: async () => {}, delete: async () => {} } },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    sdk: {},
  } as unknown as BbPluginApi;
  await plugin(bb);
  return routes;
}

async function request(
  routes: readonly RegisteredRoute[],
  method: string,
  routePath: string,
  headers: Record<string, string> = {},
): Promise<{ route: RegisteredRoute; response: Response }> {
  const parsedUrl = new URL(routePath, "http://plugin.local");
  const route = routes.find(
    (entry) =>
      entry.method === method.toUpperCase() && entry.path === parsedUrl.pathname,
  );
  if (route === undefined) {
    throw new Error(`route ${method} ${parsedUrl.pathname} not registered`);
  }
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const response = await route.handler({
    req: {
      header: (name) => lower[name.toLowerCase()],
      query: (name) => parsedUrl.searchParams.get(name) ?? undefined,
      url: parsedUrl.href,
    },
  });
  return { route, response };
}

afterEach(() => {
  setPumpModuleLoader(null);
});

describe("HTTP asset routes (font + dist/lazy on-demand chunks)", () => {
  it("serves nerd-symbols.woff2 with versioned immutable caching, safe unversioned caching, and ETag/304", async () => {
    const routes = await loadHttpRoutes();
    const expected = readFileSync(join(root, "fonts/nerd-symbols.woff2"));
    const hash = symbolFontHash();
    expect(hash).toMatch(/^[0-9a-f]{8}$/);

    // Versioned request (?v=<hash>) gets immutable caching.
    const { route: getRoute, response: getRes } = await request(
      routes,
      "GET",
      `/fonts/nerd-symbols.woff2?v=${hash}`,
    );
    expect(getRoute.auth).toBe("local");
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("font/woff2");
    expect(getRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = getRes.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    const body = Buffer.from(await getRes.arrayBuffer());
    expect(body.subarray(0, 4).toString("ascii")).toBe("wOF2");
    expect(body.byteLength).toBe(expected.byteLength);

    // Unversioned or mismatched request gets revalidating cache headers.
    const { response: unversioned } = await request(
      routes,
      "GET",
      "/fonts/nerd-symbols.woff2",
    );
    expect(unversioned.status).toBe(200);
    expect(unversioned.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );

    const { response: mismatched } = await request(
      routes,
      "GET",
      "/fonts/nerd-symbols.woff2?v=deadbeef",
    );
    expect(mismatched.status).toBe(200);
    expect(mismatched.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );

    // Conditional request with matching ETag returns 304.
    const { response: notModified } = await request(
      routes,
      "GET",
      `/fonts/nerd-symbols.woff2?v=${hash}`,
      { "if-none-match": `W/${etag}` },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );

    const { route: headRoute, response: headRes } = await request(
      routes,
      "HEAD",
      `/fonts/nerd-symbols.woff2?v=${hash}`,
    );
    expect(headRoute.auth).toBe("local");
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("font/woff2");
    expect(headRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(Number(headRes.headers.get("content-length"))).toBe(expected.byteLength);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves the on-demand pump chunk from dist/lazy/ with RFC Accept-Encoding negotiation", async () => {
    const routes = await loadHttpRoutes();
    const file = pumpChunkFile();
    const expected = readFileSync(join(root, "dist/lazy", file));
    expect(expected.toString("utf8")).toContain(symbolFontHash());

    const { route: plainRoute, response: plain } = await request(
      routes,
      "GET",
      `/c/${file}`,
    );
    expect(plainRoute.auth).toBe("local");
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(plain.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(plain.headers.get("vary")).toBe("accept-encoding");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(Buffer.from(await plain.arrayBuffer()).equals(expected)).toBe(true);

    const { response: br } = await request(routes, "GET", `/c/${file}`, {
      "accept-encoding": "gzip, br",
    });
    expect(br.status).toBe(200);
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(
      brotliDecompressSync(Buffer.from(await br.arrayBuffer())).equals(expected),
    ).toBe(true);

    // Case-insensitive Accept-Encoding.
    const { response: upperBr } = await request(routes, "GET", `/c/${file}`, {
      "accept-encoding": "BR",
    });
    expect(upperBr.status).toBe(200);
    expect(upperBr.headers.get("content-encoding")).toBe("br");

    // Explicit q=0 excludes br and falls back to gzip.
    const { response: qZeroBr } = await request(routes, "GET", `/c/${file}`, {
      "accept-encoding": "br;q=0, gzip;q=1",
    });
    expect(qZeroBr.status).toBe(200);
    expect(qZeroBr.headers.get("content-encoding")).toBe("gzip");
    expect(
      gunzipSync(Buffer.from(await qZeroBr.arrayBuffer())).equals(expected),
    ).toBe(true);

    const { response: head } = await request(routes, "HEAD", `/c/${file}`);
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("parses Accept-Encoding weights and q=0 rules accurately", () => {
    const both = { br: true, gzip: true };
    expect(pickEncoding(undefined, both)).toBeNull();
    expect(pickEncoding("BR", both)).toBe("br");
    expect(pickEncoding("br;q=0, gzip;q=1", both)).toBe("gzip");
    expect(pickEncoding("br;q=0.0, gzip;q=0.5", both)).toBe("gzip");
    expect(pickEncoding("br;q=0.5, gzip;q=0.9", both)).toBe("gzip");
    expect(pickEncoding("br;q=0, *;q=1", both)).toBe("gzip");
    expect(pickEncoding("*;q=0", both)).toBeNull();
  });

  it("caches pump chunk loads and retries after failure", async () => {
    expect(pumpChunkUrl()).toContain(
      `/api/v1/plugins/floating-terminal/http/c/${pumpChunkFile()}`,
    );

    let calls = 0;
    const fakeModule = { TerminalPump: class {} } as unknown as typeof import("./pump");
    setPumpModuleLoader(async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      return fakeModule;
    });

    await expect(loadPumpModule()).rejects.toThrow("network down");
    const first = await loadPumpModule();
    const second = await loadPumpModule();
    expect(first).toBe(fakeModule);
    expect(second).toBe(fakeModule);
    expect(calls).toBe(2);
  });
});
