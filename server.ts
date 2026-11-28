// bb-plugin-floating-terminal — backend.
//
// A tab manager in front of `bb.sdk.terminals`. The floating window's
// navigation is a tab strip; each tab maps to one real PTY session on some
// host. The open-tab list and the active tab are kv-persisted, so closing the
// window, reloading the app, or restarting bb reattaches every surviving shell
// instead of losing them.
//
// Two rules make the client/server dance safe, and both matter much more on a
// remote host where a round trip is ~100ms rather than ~2ms:
//
//  1. Every read-modify-write of the kv tab list runs inside `serialize`, so
//     overlapping mutations cannot read the same snapshot and silently drop
//     each other's session — leaking a live PTY that no longer appears in any
//     list. The slow SDK calls (close, and above all create, which spawns a
//     PTY) run *outside* the mutex: plugins share one process, and holding it
//     across a slow host queued every other handler behind one open.
//  2. Every response that carries tab state carries a monotonic `revision`.
//     The client applies a snapshot only if it is newer than the last one it
//     applied, so a slow `init` can never resurrect a closed tab or drop a
//     freshly opened one just because it started earlier.
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { worktreeLabel } from "./lib/scopes";
import { meaningfulShellTitle } from "./lib/terminal-io";
import { z } from "zod";

/** Cap on the scrollback replayed when the window (re)attaches to a session. */
const REPLAY_TAIL_BYTES = 256_000;
/** HTTP route that serves the bundled Nerd Font symbols lazily as binary WOFF2. */
const FONT_ROUTE_PATH = "/fonts/nerd-symbols.woff2";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const REVALIDATING_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

/** Parse an Accept-Encoding header per RFC 9110 (case-insensitive, respects q=0 and weights). */
export function pickEncoding(
  acceptHeader: string | undefined,
  available: { br: boolean; gzip: boolean },
): "br" | "gzip" | null {
  if (!acceptHeader) return null;
  const weights = new Map<string, number>();
  for (const part of acceptHeader.split(",")) {
    const segments = part.trim().split(";");
    const coding = segments[0]?.trim().toLowerCase();
    if (!coding) continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]!.trim();
      const match = /^q\s*=\s*(.+)$/i.exec(param);
      if (!match) continue;
      const parsed = Number(match[1]!.trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        valid = false;
        break;
      }
      q = parsed;
    }
    if (!valid) continue;
    const prev = weights.get(coding);
    if (prev === undefined || q > prev) weights.set(coding, q);
  }
  const star = weights.get("*") ?? 0;
  const weightOf = (coding: "br" | "gzip"): number => {
    const explicit = weights.get(coding);
    return explicit !== undefined ? explicit : star;
  };
  const brQ = available.br ? weightOf("br") : 0;
  const gzipQ = available.gzip ? weightOf("gzip") : 0;
  if (brQ <= 0 && gzipQ <= 0) return null;
  return brQ >= gzipQ ? "br" : "gzip";
}

function pluginDir(): string {
  return import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
}

async function firstExisting(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const scopeSchema = z.object({
  /** Stable id: `home:<hostId>` or `project:<projectId>`. */
  key: z.string(),
  label: z.string(),
  /** Absolute path, or "~" for the host's home directory. */
  detail: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  /** Null means "start in the host's home directory". */
  cwd: z.string().nullable(),
  online: z.boolean(),
  /**
   * `worktree` is a thread's own environment — an isolated checkout that is
   * not the project's default one. Never listed; resolved from the thread in
   * view and offered as "Here".
   */
  kind: z.enum(["project", "home", "worktree"]),
});

const tabSchema = z.object({
  terminalId: z.string(),
  scopeKey: z.string(),
  label: z.string(),
  hostName: z.string(),
  cwd: z.string(),
  status: z.string(),
  exitCode: z.number().int().nullable(),
  /**
   * A title the shell set over OSC, or null while the session still wears the
   * one `createSession` stamped. Lives on the bb session rather than in plugin
   * storage, so `bb terminal list` and bb's own UI show the same name.
   */
  shellTitle: z.string().nullable(),
  /** A name the user gave the tab. Stored with the tab, so it survives restarts. */
  customName: z.string().nullable(),
});

/** The authoritative tab state, versioned so stale replies can be discarded. */
const snapshotSchema = z.object({
  revision: z.number().int(),
  tabs: z.array(tabSchema),
  activeTabId: z.string().nullable(),
});

const geometrySchema = z.object({
  cols: z.number().int().min(1).max(2000),
  rows: z.number().int().min(1).max(2000),
});

/** Longest name a tab can be given; past this the strip is only truncating. */
const TAB_NAME_MAX = 60;
const idSchema = z.string().min(1).max(200);

export const rpcContract = defineRpcContract({
  /** Everything the window needs on open: directories, surviving tabs, prefs. */
  init: {
    input: z.null(),
    output: z.object({
      snapshot: snapshotSchema,
      scopes: z.array(scopeSchema),
      /** Scope keys, most recently opened first. Drives the suggestion order. */
      recentScopeKeys: z.array(z.string()),
      prefs: z.object({
        fontSize: z.number().int(),
        shortcutEnabled: z.boolean(),
      }),
    }),
  },
  /**
   * The directory the person is looking at: the thread's own worktree when it
   * has one, else the project's checkout. Null on a page with neither.
   */
  context: {
    input: z
      .object({ projectId: idSchema.nullable(), threadId: idSchema.nullable() })
      .strict(),
    output: z.object({ here: scopeSchema.nullable() }),
  },
  openTab: {
    input: z.object({ scopeKey: z.string() }).extend(geometrySchema.shape).strict(),
    output: z.object({ snapshot: snapshotSchema, opened: tabSchema }),
  },
  closeTab: {
    input: z.object({ terminalId: z.string() }).strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  setActiveTab: {
    input: z.object({ terminalId: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  /** Adopt an OSC title the shell set. Null restores the default name. */
  renameTab: {
    input: z
      .object({ terminalId: z.string(), title: z.string().nullable() })
      .strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  /** Give a tab a name of its own. Null or blank goes back to automatic naming. */
  nameTab: {
    input: z
      .object({ terminalId: z.string(), name: z.string().max(200).nullable() })
      .strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  /** Move a tab to another position in the strip. */
  moveTab: {
    input: z
      .object({ terminalId: z.string(), toIndex: z.number().int().min(0).max(1000) })
      .strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  /** Kill this tab's shell and start a fresh one in the same directory. */
  restartTab: {
    input: z
      .object({ terminalId: z.string() })
      .extend(geometrySchema.shape)
      .strict(),
    output: z.object({ snapshot: snapshotSchema, restarted: tabSchema }),
  },
  /**
   * Pull output written after `sinceSeq`. Session status is resolved only on an
   * idle read: while bytes are flowing the shell is alive by definition, and
   * this keeps the hot polling path to a single call.
   */
  read: {
    input: z
      .object({
        terminalId: z.string(),
        sinceSeq: z.number().int().min(0),
        replay: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      chunks: z.array(
        z.object({ seq: z.number().int(), dataBase64: z.string() }),
      ),
      nextSeq: z.number().int(),
      /** True when the ring buffer dropped bytes before `sinceSeq`. */
      truncated: z.boolean(),
      /** Present on idle reads and when the session is gone. */
      status: z.string().nullable(),
      exitCode: z.number().int().nullable(),
    }),
  },
  write: {
    input: z.object({ terminalId: z.string(), dataBase64: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  resize: {
    input: z
      .object({ terminalId: z.string() })
      .extend(geometrySchema.shape)
      .strict(),
    output: z.object({ ok: z.boolean() }),
  },
});

type Scope = z.infer<typeof scopeSchema>;
type Tab = z.infer<typeof tabSchema>;
type Snapshot = z.infer<typeof snapshotSchema>;

interface StoredTab {
  terminalId: string;
  scopeKey: string;
  /** The user's name for the tab, when they gave it one. */
  name?: string | null;
  /**
   * Captured at open for worktree tabs. Their scope is resolved from an
   * environment rather than listed, so a later snapshot has nothing to look
   * the label up in.
   */
  label?: string;
  hostName?: string;
}

/**
 * Hard ceiling on any single SDK round trip made from an RPC handler. Plugins
 * run in-process: a hung call to a flaky remote host used to hold a handler
 * (and the serialize queue behind it) for 7+ seconds. On timeout we answer
 * from cached state instead of waiting.
 */
const SDK_TIMEOUT_MS = 1500;
/** Session creation legitimately takes longer on a remote host. */
const CREATE_TIMEOUT_MS = 5000;
/** How long a scopes listing may be served from cache. */
const SCOPES_TTL_MS = 3000;
/**
 * How long a session status from the last `terminals.get` may answer idle
 * reads. The pump polls every 320ms when quiet, and resolving status live on
 * each of those put a second remote round trip behind every poll — against a
 * remote host that alone held the handler for hundreds of milliseconds.
 */
const STATUS_TTL_MS = 2500;
/** How long a verified tab snapshot may be composed from cache. */
const SNAPSHOT_TTL_MS = 4000;
/** A thread's environment changes rarely; a worktree's state a little more often. */
const THREAD_ENV_TTL_MS = 30_000;
const ENV_SCOPE_TTL_MS = 5000;
const THREAD_ENV_MAX_ENTRIES = 500;
const ENV_SCOPE_MAX_ENTRIES = 200;
const STATUS_MAX_ENTRIES = 200;

class SdkTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "SdkTimeoutError";
  }
}

/** Small bounded TTL cache so long-running bb sessions never leak map entries. */
class TtlCache<K, V> {
  private readonly entries = new Map<K, { at: number; value: V }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V): void {
    const now = Date.now();
    this.entries.delete(key);
    this.entries.set(key, { at: now, value });
    if (this.entries.size <= this.maxEntries) return;
    for (const [candidate, entry] of this.entries) {
      if (now - entry.at >= this.ttlMs) this.entries.delete(candidate);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: K): void {
    this.entries.delete(key);
  }
}

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  // The underlying call keeps running; make sure its eventual rejection is
  // never an unhandled one.
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new SdkTimeoutError(label, ms)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Run an SDK call that accepts `signal`, cancelling the underlying request on
 * timeout (or caller disconnect) instead of abandoning it in flight.
 */
async function withSdkSignal<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(ms);
  const signal =
    parentSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([parentSignal, timeoutSignal]);
  try {
    return await withTimeout(work(signal), ms, label);
  } catch (error) {
    if (error instanceof SdkTimeoutError) throw error;
    if (timeoutSignal.aborted || (isAbortLikeError(error) && !parentSignal?.aborted)) {
      throw new SdkTimeoutError(label, ms);
    }
    throw error;
  }
}

interface FontAsset {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
  hash: string;
}

let cachedFontAssetPromise: Promise<FontAsset | null> | null = null;

/**
 * Resolve `fonts/nerd-symbols.woff2` asynchronously whether running directly
 * from `server.ts` (path install) or from `dist/server.js` (git/npm install).
 */
async function loadFontAsset(): Promise<FontAsset | null> {
  if (cachedFontAssetPromise !== null) return cachedFontAssetPromise;
  const here = pluginDir();
  const pending = (async (): Promise<FontAsset | null> => {
    const filePath = await firstExisting([
      path.join(here, "fonts", "nerd-symbols.woff2"),
      path.resolve(here, "..", "fonts", "nerd-symbols.woff2"),
    ]);
    if (filePath === null) return null;
    const raw = await readFile(filePath);
    const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
    bytes.set(raw);
    const digest = createHash("sha256").update(raw).digest("hex");
    return {
      bytes,
      etag: `"${digest.slice(0, 16)}"`,
      hash: digest.slice(0, 8),
    };
  })().catch(() => {
    if (cachedFontAssetPromise === pending) cachedFontAssetPromise = null;
    return null;
  });
  cachedFontAssetPromise = pending;
  return pending;
}

async function registerChunkRoutes(bb: BbPluginApi): Promise<void> {
  const here = pluginDir();
  // On-demand JS chunks (dist/lazy/, committed) with immutable caching and
  // precompressed brotli/gzip variants. Uses dist/lazy/ so bb's plugin-build
  // (which owns dist/chunks/) never deletes them.
  const chunkManifest = await firstExisting([
    path.join(here, "dist", "lazy", "manifest.json"),
    path.join(here, "lazy", "manifest.json"),
  ]);
  if (chunkManifest === null) {
    bb.log.warn("no dist/lazy/manifest.json: run npm run build:chunks");
    return;
  }
  const chunkDir = path.dirname(chunkManifest);
  const manifest = JSON.parse(await readFile(chunkManifest, "utf8")) as {
    files: Record<string, number>;
  };
  for (const name of Object.keys(manifest.files)) {
    const file = path.join(chunkDir, name);
    const identity = new Uint8Array(await readFile(file));
    const br = await readFile(`${file}.br`)
      .then((b) => new Uint8Array(b))
      .catch(() => null);
    const gzip = await readFile(`${file}.gz`)
      .then((b) => new Uint8Array(b))
      .catch(() => null);
    const type = name.endsWith(".css")
      ? "text/css; charset=utf-8"
      : "text/javascript; charset=utf-8";
    const serveChunk =
      (method: "GET" | "HEAD") =>
      (c: { req: { header: (k: string) => string | undefined } }) => {
        const encoding = pickEncoding(c.req.header("accept-encoding"), {
          br: br !== null,
          gzip: gzip !== null,
        });
        const body =
          encoding === "br" && br !== null
            ? br
            : encoding === "gzip" && gzip !== null
              ? gzip
              : identity;
        const headers: Record<string, string> = {
          "content-type": type,
          "content-length": String(body.byteLength),
          "cache-control": IMMUTABLE_CACHE,
          vary: "accept-encoding",
          "x-content-type-options": "nosniff",
        };
        if (encoding !== null) headers["content-encoding"] = encoding;
        return new Response(method === "HEAD" ? null : new Uint8Array(body), {
          status: 200,
          headers,
        });
      };
    bb.http.route("GET", `/c/${name}`, serveChunk("GET"), { auth: "local" });
    bb.http.route("HEAD", `/c/${name}`, serveChunk("HEAD"), { auth: "local" });
  }
}

const TABS_KEY = "open-tabs";
const RECENT_KEY = "recent-scopes";
/** Enough to be useful as suggestions without becoming a second history UI. */
const RECENT_LIMIT = 6;
const ACTIVE_TAB_KEY = "active-tab";
const REVISION_KEY = "revision";

function isLiveStatus(status: string): boolean {
  return status === "running" || status === "starting";
}

export default async function plugin(bb: BbPluginApi) {
  await registerChunkRoutes(bb);

  const settings = bb.settings.define({
    fontSize: {
      type: "select",
      label: "Font size",
      options: ["11", "12", "13", "14", "16", "18"],
      default: "13",
    },
    shortcutEnabled: {
      type: "boolean",
      label: "Toggle with Ctrl+`",
      default: true,
    },
  });

  function serveFont(method: "GET" | "HEAD") {
    return async (context: {
      req: {
        header: (name: string) => string | undefined;
        query?: (name: string) => string | undefined;
        url?: string;
      };
    }): Promise<Response> => {
      const asset = await loadFontAsset();
      if (asset === null) {
        return new Response("Font asset not found", { status: 404 });
      }
      let version = context.req.query?.("v");
      if (version === undefined && typeof context.req.url === "string") {
        try {
          version =
            new URL(context.req.url, "http://plugin.local").searchParams.get("v") ??
            undefined;
        } catch {
          version = undefined;
        }
      }
      const cacheControl =
        version === asset.hash ? IMMUTABLE_CACHE : REVALIDATING_CACHE;
      const headers = new Headers({
        "content-type": "font/woff2",
        "cache-control": cacheControl,
        etag: asset.etag,
        "x-content-type-options": "nosniff",
      });
      const ifNoneMatch = context.req.header("if-none-match");
      if (
        ifNoneMatch !== undefined &&
        ifNoneMatch
          .split(",")
          .some((tag) => tag.trim().replace(/^W\//, "") === asset.etag)
      ) {
        return new Response(null, { status: 304, headers });
      }
      headers.set("content-length", String(asset.bytes.byteLength));
      return new Response(method === "HEAD" ? null : asset.bytes, {
        status: 200,
        headers,
      });
    };
  }

  bb.http.route("GET", FONT_ROUTE_PATH, serveFont("GET"), { auth: "local" });
  bb.http.route("HEAD", FONT_ROUTE_PATH, serveFont("HEAD"), { auth: "local" });

  function publishTabs(revision: number): void {
    try {
      bb.realtime.publish("tabs", { revision });
    } catch {
      // Realtime signals are best-effort; open clients still resync on focus/open.
    }
  }

  // Serializes every read-modify-write of the tab list. Plugin handlers share
  // one Node process, so a promise chain is a sufficient mutex.
  let mutations: Promise<unknown> = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = mutations.then(work, work);
    // Swallow rejections on the chain itself, or one failed mutation would
    // reject every subsequent one.
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Every directory a tab can open in: every checkout source of each project
   * across connected machines, plus one home entry per machine. Labels stay
   * short — the picker and the tab strip both group or qualify by machine
   * themselves.
   */
  let scopesCache: { at: number; scopes: Scope[] } | null = null;

  async function listScopes(parentSignal?: AbortSignal): Promise<Scope[]> {
    if (scopesCache !== null && Date.now() - scopesCache.at < SCOPES_TTL_MS) {
      return scopesCache.scopes;
    }
    let hosts, projects;
    try {
      [hosts, projects] = await Promise.all([
        withSdkSignal(
          (signal) => bb.sdk.hosts.list({ signal }),
          SDK_TIMEOUT_MS,
          "hosts.list",
          parentSignal,
        ),
        withSdkSignal(
          (signal) => bb.sdk.projects.list({ signal }),
          SDK_TIMEOUT_MS,
          "projects.list",
          parentSignal,
        ),
      ]);
    } catch (error) {
      // Serve stale scopes rather than block the handler behind a slow call.
      if (scopesCache !== null) return scopesCache.scopes;
      throw error;
    }
    const hostsById = new Map(hosts.map((host) => [host.id, host]));
    const scopes: Scope[] = [];

    for (const project of projects) {
      const defaultSource =
        project.sources.find((entry) => entry.isDefault) ?? project.sources[0];
      if (defaultSource === undefined) continue;
      const seenSources = new Set<string>();
      const seenKeys = new Set<string>();
      let sourceIndex = 0;
      const orderedSources = [
        defaultSource,
        ...project.sources.filter((entry) => entry !== defaultSource),
      ];
      for (const source of orderedSources) {
        const dedupeKey = `${source.hostId}\0${source.path}`;
        if (seenSources.has(dedupeKey)) continue;
        seenSources.add(dedupeKey);
        const host = hostsById.get(source.hostId);
        // Keep `project:<id>` on the default source for backward compatibility
        // with stored tabs and recents; secondary machine checkouts get a
        // host-qualified key so multi-machine projects stay reachable.
        const baseKey =
          source === defaultSource
            ? `project:${project.id}`
            : `project:${project.id}:${source.hostId}`;
        const key = seenKeys.has(baseKey) ? `${baseKey}:${sourceIndex}` : baseKey;
        seenKeys.add(key);
        sourceIndex += 1;
        scopes.push({
          key,
          label: project.name,
          detail: source.path,
          hostId: source.hostId,
          hostName: host?.name ?? source.hostId,
          cwd: source.path,
          online: host?.status === "connected",
          kind: "project",
        });
      }
    }

    for (const host of hosts) {
      scopes.push({
        key: `home:${host.id}`,
        label: "Home",
        detail: "~",
        hostId: host.id,
        hostName: host.name,
        cwd: null,
        online: host.status === "connected",
        kind: "home",
      });
    }

    scopesCache = { at: Date.now(), scopes };
    return scopes;
  }

  const threadEnvCache = new TtlCache<string, string | null>(
    THREAD_ENV_TTL_MS,
    THREAD_ENV_MAX_ENTRIES,
  );
  const envScopeCache = new TtlCache<string, Scope | null>(
    ENV_SCOPE_TTL_MS,
    ENV_SCOPE_MAX_ENTRIES,
  );

  function basename(path: string): string {
    const segments = path.split("/").filter((part) => part !== "");
    return segments[segments.length - 1] ?? path;
  }

  async function threadEnvironmentId(
    threadId: string,
    parentSignal?: AbortSignal,
  ): Promise<string | null> {
    const cached = threadEnvCache.get(threadId);
    if (cached !== undefined) return cached;
    const result = (await withSdkSignal(
      (signal) => bb.sdk.threads.get({ threadId, signal }),
      SDK_TIMEOUT_MS,
      "threads.get",
      parentSignal,
    )) as { environmentId?: string | null; thread?: { environmentId?: string | null } };
    const environmentId =
      result.environmentId ?? result.thread?.environmentId ?? null;
    threadEnvCache.set(threadId, environmentId);
    return environmentId;
  }

  /**
   * The directory an environment lives in, as a scope. When it is one of the
   * project's checkouts that project scope comes back instead, so "Here" and
   * the project row are one entry — same recents, same tab label.
   */
  async function environmentScope(
    environmentId: string,
    parentSignal?: AbortSignal,
  ): Promise<Scope | null> {
    const cached = envScopeCache.get(environmentId);
    if (cached !== undefined) return cached;
    const [environment, scopes] = await Promise.all([
      withSdkSignal(
        (signal) => bb.sdk.environments.get({ environmentId, signal }),
        SDK_TIMEOUT_MS,
        "environments.get",
        parentSignal,
      ),
      listScopes(parentSignal),
    ]);
    let scope: Scope | null = null;
    if (environment.path !== null && environment.status === "ready") {
      const path = environment.path;
      const checkout = scopes.find(
        (entry) =>
          entry.kind === "project" &&
          entry.hostId === environment.hostId &&
          entry.cwd === path,
      );
      const home = scopes.find(
        (entry) => entry.kind === "home" && entry.hostId === environment.hostId,
      );
      scope = checkout ?? {
        key: `env:${environment.id}`,
        label:
          environment.name ??
          (environment.branchName === null ? basename(path) : worktreeLabel(environment.branchName)),
        detail: path,
        hostId: environment.hostId,
        hostName: home?.hostName ?? environment.hostId,
        cwd: path,
        online: home?.online ?? true,
        kind: "worktree",
      };
    }
    envScopeCache.set(environmentId, scope);
    return scope;
  }

  async function readStoredTabs(): Promise<StoredTab[]> {
    return (await bb.storage.kv.get<StoredTab[]>(TABS_KEY)) ?? [];
  }

  async function readRecent(): Promise<string[]> {
    return (await bb.storage.kv.get<string[]>(RECENT_KEY)) ?? [];
  }

  /**
   * Most recent first, no duplicates. Worktrees stay out: they come and go
   * with their threads, and "Here" already offers the one in view.
   */
  async function rememberRecent(scopeKey: string): Promise<void> {
    if (scopeKey.startsWith("env:")) return;
    const next = [scopeKey, ...(await readRecent()).filter((k) => k !== scopeKey)];
    await bb.storage.kv.set(RECENT_KEY, next.slice(0, RECENT_LIMIT));
  }

  async function bumpRevision(): Promise<number> {
    const next = ((await bb.storage.kv.get<number>(REVISION_KEY)) ?? 0) + 1;
    await bb.storage.kv.set(REVISION_KEY, next);
    return next;
  }

  /** Fallback naming for a tab whose scope has since disappeared. */
  function labelFromCwd(cwd: string): string {
    const segments = cwd.split("/").filter((part) => part !== "");
    return segments[segments.length - 1] ?? cwd;
  }

  /**
   * The name `createSession` stamps on a new session. A session still wearing
   * it has no shell title of its own, which is how the tab strip knows to keep
   * showing the directory instead.
   */
  function defaultTitle(label: string, hostName: string): string {
    return hostName === "" ? label : `${label} \u00b7 ${hostName}`;
  }

  /** Last tab state we successfully resolved, per terminal id. */
  const lastKnownTabs = new Map<string, Tab>();
  /** Last status `terminals.get` reported, per terminal id, for idle reads. */
  const statusCache = new TtlCache<
    string,
    { status: string; exitCode: number | null }
  >(STATUS_TTL_MS, STATUS_MAX_ENTRIES);
  /** When the tab list was last verified against the live sessions. */
  let lastVerifiedAt = 0;

  function rememberStatus(
    terminalId: string,
    status: string,
    exitCode: number | null,
  ): void {
    statusCache.set(terminalId, { status, exitCode });
  }

  function forgetTab(terminalId: string): void {
    lastKnownTabs.delete(terminalId);
    statusCache.delete(terminalId);
  }

  /** What only the stored entry knows: the user's name for the tab. */
  function withStored(tab: Tab, entry: StoredTab): Tab {
    const customName = entry.name ?? null;
    return tab.customName === customName ? tab : { ...tab, customName };
  }

  function finishSnapshot(
    tabs: Tab[],
    revision: number,
    storedActive: string | null | undefined,
  ): Snapshot {
    const activeTabId =
      tabs.find((tab) => tab.terminalId === storedActive)?.terminalId ??
      tabs[0]?.terminalId ??
      null;
    return { revision, tabs, activeTabId };
  }

  /**
   * Build the authoritative snapshot. In steady state this composes from the
   * in-memory tab cache and kv alone — no SDK round trips — because every
   * mutation keeps the cache current. The live verification (which is also
   * what drops tabs whose session no longer exists) runs only when the cache
   * is stale, incomplete after a reload, or invalidated by a read that saw a
   * session die. Always call inside `serialize` — a verification writes back
   * the pruned list.
   */
  async function snapshot(
    parentSignal?: AbortSignal,
    ignoredTitles?: ReadonlyMap<string, string>,
  ): Promise<Snapshot> {
    const stored = await readStoredTabs();
    if (
      Date.now() - lastVerifiedAt < SNAPSHOT_TTL_MS &&
      stored.every((entry) => lastKnownTabs.has(entry.terminalId))
    ) {
      const [revision, storedActive] = await Promise.all([
        bb.storage.kv.get<number>(REVISION_KEY),
        bb.storage.kv.get<string>(ACTIVE_TAB_KEY),
      ]);
      return finishSnapshot(
        stored.map((entry) => withStored(lastKnownTabs.get(entry.terminalId)!, entry)),
        revision ?? 0,
        storedActive,
      );
    }
    return verifiedSnapshot(stored, parentSignal, ignoredTitles);
  }

  async function verifiedSnapshot(
    stored: StoredTab[],
    parentSignal?: AbortSignal,
    ignoredTitles?: ReadonlyMap<string, string>,
  ): Promise<Snapshot> {
    const [scopes, storedActive] = await Promise.all([
      listScopes(parentSignal),
      bb.storage.kv.get<string>(ACTIVE_TAB_KEY),
    ]);

    let sawTimeout = false;
    // One parallel, timeout-guarded round instead of a sequential get per tab:
    // the old loop held the handler for (tab count × round trip) — seconds
    // against a slow remote host — and everything queued behind it.
    const resolved = await Promise.all(
      stored.map(async (entry) => {
        try {
          const session = await withSdkSignal(
            (signal) =>
              bb.sdk.terminals.get({ terminalId: entry.terminalId, signal }),
            SDK_TIMEOUT_MS,
            "terminals.get",
            parentSignal,
          );
          rememberStatus(session.id, session.status, session.exitCode);
          if (!isLiveStatus(session.status)) return null;
          const scope =
            scopes.find((item) => item.key === entry.scopeKey) ?? null;
          const label =
            entry.label ?? scope?.label ?? labelFromCwd(session.initialCwd);
          const hostName = entry.hostName ?? scope?.hostName ?? "";
          const customName = entry.name ?? null;
          const ignoredTitle = ignoredTitles?.get(entry.terminalId);
          const tab: Tab = {
            terminalId: session.id,
            scopeKey: entry.scopeKey,
            label,
            hostName,
            cwd: session.initialCwd,
            status: session.status,
            exitCode: session.exitCode,
            // A user-named tab owns the bb session title; do not echo that
            // custom name (or one just cleared in nameTab) back as an OSC title.
            shellTitle:
              customName !== null ||
              (ignoredTitle !== undefined && session.title === ignoredTitle)
                ? null
                : meaningfulShellTitle(session.title, {
                    label,
                    defaultTitle: defaultTitle(label, hostName),
                    cwd: session.initialCwd,
                  }),
            customName,
          };
          lastKnownTabs.set(tab.terminalId, tab);
          return tab;
        } catch (error) {
          if (parentSignal?.aborted) {
            // Caller disconnected mid-verification: bail out without mutating
            // shared caches or pruning live tabs from kv.
            throw error;
          }
          if (error instanceof SdkTimeoutError || isAbortLikeError(error)) {
            // Slow, not gone: keep the tab on its last known state rather
            // than pruning a live session just because the host is laggy.
            sawTimeout = true;
            const known = lastKnownTabs.get(entry.terminalId);
            return known === undefined ? null : withStored(known, entry);
          }
          // Session is gone entirely; drop the tab.
          forgetTab(entry.terminalId);
          return null;
        }
      }),
    );
    if (parentSignal?.aborted) {
      throw parentSignal.reason instanceof Error
        ? parentSignal.reason
        : new DOMException("The operation was aborted.", "AbortError");
    }
    const tabs: Tab[] = resolved.filter((tab): tab is Tab => tab !== null);

    let revision = (await bb.storage.kv.get<number>(REVISION_KEY)) ?? 0;
    if (tabs.length !== stored.length && !sawTimeout) {
      // Pruning is itself a change, so it earns a new revision.
      const kept = new Set(tabs.map((tab) => tab.terminalId));
      await bb.storage.kv.set(
        TABS_KEY,
        stored.filter((entry) => kept.has(entry.terminalId)),
      );
      revision = await bumpRevision();
      publishTabs(revision);
    }

    // A timed-out host answered from last-known state; retrying inside the
    // TTL would only re-block on the same slow host, so stamp either way.
    lastVerifiedAt = Date.now();
    return finishSnapshot(tabs, revision, storedActive);
  }

  async function requireScope(
    scopeKey: string,
    parentSignal?: AbortSignal,
  ): Promise<Scope> {
    const scope = scopeKey.startsWith("env:")
      ? await environmentScope(scopeKey.slice("env:".length), parentSignal).catch(() => null)
      : (await listScopes(parentSignal)).find((entry) => entry.key === scopeKey);
    if (scope === undefined || scope === null) {
      throw new Error("That directory is no longer available.");
    }
    if (!scope.online) {
      throw new Error(`${scope.hostName} is disconnected.`);
    }
    return scope;
  }

  async function createSession(
    scope: Scope,
    cols: number,
    rows: number,
    customName: string | null = null,
  ): Promise<Tab> {
    const created = await withTimeout(
      bb.sdk.terminals.create({
        cols,
        rows,
        scope: { kind: "host_path", hostId: scope.hostId, cwd: scope.cwd },
        // `bb terminal list` has no grouping to lean on, so name the machine here
        // unless the user already gave the tab a custom name.
        title: customName ?? defaultTitle(scope.label, scope.hostName),
      }),
      CREATE_TIMEOUT_MS,
      "terminals.create",
    );
    bb.log.info(`opened ${created.id} in ${created.initialCwd}`);
    return {
      terminalId: created.id,
      scopeKey: scope.key,
      label: scope.label,
      hostName: scope.hostName,
      cwd: created.initialCwd,
      status: created.status,
      exitCode: created.exitCode,
      shellTitle: null,
      customName,
    };
  }

  /** A worktree's label cannot be looked up later, so the entry carries it. */
  function storedEntry(tab: Tab, scope: Scope): StoredTab {
    return scope.kind === "worktree"
      ? {
          terminalId: tab.terminalId,
          scopeKey: tab.scopeKey,
          label: tab.label,
          hostName: tab.hostName,
        }
      : { terminalId: tab.terminalId, scopeKey: tab.scopeKey };
  }

  bb.rpc.register(rpcContract, {
    async init(_input, context) {
      const signal = context?.experimental_signal;
      const [snap, scopes, recentScopeKeys, values] = await Promise.all([
        serialize(() => snapshot(signal)),
        listScopes(signal),
        readRecent(),
        settings.get(),
      ]);
      const parsedFontSize = Number.parseInt(values.fontSize, 10);
      return {
        snapshot: snap,
        scopes,
        recentScopeKeys,
        prefs: {
          fontSize: Number.isFinite(parsedFontSize) ? parsedFontSize : 13,
          shortcutEnabled: values.shortcutEnabled,
        },
      };
    },

    async context({ projectId, threadId }, context) {
      const signal = context?.experimental_signal;
      if (threadId !== null) {
        try {
          const environmentId = await threadEnvironmentId(threadId, signal);
          const scope =
            environmentId === null
              ? null
              : await environmentScope(environmentId, signal);
          if (scope !== null) return { here: scope };
        } catch {
          // A thread we cannot read (deleted, another account's) is not an
          // error worth surfacing; fall back to the project.
        }
      }
      if (projectId === null) return { here: null };
      try {
        const scopes = await listScopes(signal);
        return {
          here: scopes.find((entry) => entry.key === `project:${projectId}`) ?? null,
        };
      } catch {
        return { here: null };
      }
    },

    async openTab({ scopeKey, cols, rows }, context) {
      const signal = context?.experimental_signal;
      // The slow parts — resolving the scope and spawning the PTY — run
      // outside the mutation mutex. Held across a create they queued every
      // other handler (init from another window, closes, the read polls)
      // behind one slow host for up to the whole create timeout.
      const scope = await requireScope(scopeKey, signal);
      const opened = await createSession(scope, cols, rows);
      return serialize(async () => {
        const stored = await readStoredTabs();
        stored.push(storedEntry(opened, scope));
        await bb.storage.kv.set(TABS_KEY, stored);
        await bb.storage.kv.set(ACTIVE_TAB_KEY, opened.terminalId);
        await rememberRecent(opened.scopeKey);
        const revision = await bumpRevision();
        lastKnownTabs.set(opened.terminalId, opened);
        rememberStatus(opened.terminalId, opened.status, opened.exitCode);
        const snap = await snapshot(signal);
        publishTabs(revision);
        return { snapshot: snap, opened };
      });
    },

    async closeTab({ terminalId }, context) {
      const signal = context?.experimental_signal;
      // Best-effort, outside the mutex: waiting under it for a slow host to
      // confirm the close blocked every other handler for the full timeout.
      try {
        await withTimeout(
          bb.sdk.terminals.close({ terminalId, mode: "force" }),
          SDK_TIMEOUT_MS,
          "terminals.close",
        );
      } catch {
        // Already gone (or the host is slow to confirm); removing the tab
        // is still the right outcome.
      }
      return serialize(async () => {
        const remaining = (await readStoredTabs()).filter(
          (entry) => entry.terminalId !== terminalId,
        );
        await bb.storage.kv.set(TABS_KEY, remaining);

        const storedActive = await bb.storage.kv.get<string>(ACTIVE_TAB_KEY);
        if (storedActive === terminalId) {
          const next = remaining[remaining.length - 1]?.terminalId;
          if (next === undefined) await bb.storage.kv.delete(ACTIVE_TAB_KEY);
          else await bb.storage.kv.set(ACTIVE_TAB_KEY, next);
        }
        forgetTab(terminalId);
        const revision = await bumpRevision();
        const snap = await snapshot(signal);
        publishTabs(revision);
        return { snapshot: snap };
      });
    },

    async setActiveTab({ terminalId }) {
      return serialize(async () => {
        const stored = await readStoredTabs();
        if (!stored.some((entry) => entry.terminalId === terminalId)) {
          return { ok: false };
        }
        await bb.storage.kv.set(ACTIVE_TAB_KEY, terminalId);
        return { ok: true };
      });
    },

    async renameTab({ terminalId, title }, context) {
      const signal = context?.experimental_signal;
      // The rename round trip happens before taking the mutex; it touches no
      // plugin state, and a concurrent close simply makes it fail like a
      // dead session always could.
      const stored = await readStoredTabs();
      const entry = stored.find((tab) => tab.terminalId === terminalId);
      // Renaming a tab this window does not own would let a stale client
      // rename somebody else's session out from under them. And a tab the
      // user named keeps that name: the shell's next prompt does not get to
      // overwrite it.
      if (entry === undefined || (entry.name ?? null) !== null) {
        return serialize(async () => ({ snapshot: await snapshot(signal) }));
      }

      // Null means "go back to the name the tab was opened with", which is
      // what the tab strip falls back to showing.
      const known = lastKnownTabs.get(terminalId);
      const restored =
        known === undefined ? null : defaultTitle(known.label, known.hostName);
      const next = title ?? restored;
      if (next === null) {
        return serialize(async () => ({ snapshot: await snapshot(signal) }));
      }

      try {
        await withTimeout(
          bb.sdk.terminals.rename({ terminalId, title: next }),
          SDK_TIMEOUT_MS,
          "terminals.rename",
        );
      } catch {
        // A name is not worth failing a turn over; the next snapshot still
        // carries whatever the session actually holds.
        return serialize(async () => ({ snapshot: await snapshot(signal) }));
      }
      return serialize(async () => {
        const current = lastKnownTabs.get(terminalId);
        if (current !== undefined) {
          lastKnownTabs.set(terminalId, {
            ...current,
            shellTitle: meaningfulShellTitle(next, {
              label: current.label,
              defaultTitle: defaultTitle(current.label, current.hostName),
              cwd: current.cwd,
            }),
          });
        }
        const revision = await bumpRevision();
        const snap = await snapshot(signal);
        publishTabs(revision);
        return { snapshot: snap };
      });
    },

    async nameTab({ terminalId, name }, context) {
      const signal = context?.experimental_signal;
      const trimmed = name?.trim().replace(/\s+/g, " ").slice(0, TAB_NAME_MAX) ?? "";
      const next = trimmed === "" ? null : trimmed;
      let previousName: string | null = null;
      const result = await serialize(async () => {
        const stored = await readStoredTabs();
        const index = stored.findIndex((entry) => entry.terminalId === terminalId);
        if (index === -1) throw new Error("That tab is no longer open.");
        previousName = stored[index]!.name ?? null;
        stored[index] = { ...stored[index]!, name: next };
        await bb.storage.kv.set(TABS_KEY, stored);
        if (next === null && previousName !== null) {
          const cached = lastKnownTabs.get(terminalId);
          if (cached !== undefined && cached.shellTitle === previousName) {
            lastKnownTabs.set(terminalId, { ...cached, shellTitle: null });
          }
        }
        const revision = await bumpRevision();
        const ignoredTitles =
          next === null && previousName !== null
            ? new Map([[terminalId, previousName]])
            : undefined;
        const snap = await snapshot(signal, ignoredTitles);
        publishTabs(revision);
        return { snapshot: snap };
      });
      // bb's own terminal list shows the same name; cosmetic, so best-effort
      // and after the reply is settled.
      const known = lastKnownTabs.get(terminalId);
      if (known !== undefined) {
        const fallbackTitle =
          known.shellTitle !== null && known.shellTitle !== previousName
            ? known.shellTitle
            : defaultTitle(known.label, known.hostName);
        withTimeout(
          bb.sdk.terminals.rename({
            terminalId,
            title: next ?? fallbackTitle,
          }),
          SDK_TIMEOUT_MS,
          "terminals.rename",
        ).catch(() => {});
      }
      return result;
    },

    async moveTab({ terminalId, toIndex }, context) {
      const signal = context?.experimental_signal;
      return serialize(async () => {
        const stored = await readStoredTabs();
        const from = stored.findIndex((entry) => entry.terminalId === terminalId);
        const clamped = Math.min(toIndex, Math.max(stored.length - 1, 0));
        if (from !== -1 && from !== clamped) {
          const [entry] = stored.splice(from, 1);
          stored.splice(clamped, 0, entry!);
          await bb.storage.kv.set(TABS_KEY, stored);
          const revision = await bumpRevision();
          const snap = await snapshot(signal);
          publishTabs(revision);
          return { snapshot: snap };
        }
        return { snapshot: await snapshot(signal) };
      });
    },

    async restartTab({ terminalId, cols, rows }, context) {
      const signal = context?.experimental_signal;
      // Close + create are the two slowest calls this plugin makes, so they
      // run between two short serialized sections instead of holding the
      // mutex for their combined timeouts.
      const found = (await readStoredTabs()).find(
        (entry) => entry.terminalId === terminalId,
      );
      if (found === undefined) throw new Error("That tab is no longer open.");

      const scope = await requireScope(found.scopeKey, signal);
      try {
        await withTimeout(
          bb.sdk.terminals.close({ terminalId, mode: "force" }),
          SDK_TIMEOUT_MS,
          "terminals.close",
        );
      } catch {
        // Already dead — that is why we are restarting.
      }

      const initialCustomName = found.name ?? null;
      const restarted = await createSession(scope, cols, rows, initialCustomName);
      let concurrentRename: string | null | undefined;
      const response = await serialize(async () => {
        const stored = await readStoredTabs();
        const index = stored.findIndex(
          (entry) => entry.terminalId === terminalId,
        );
        if (index === -1) {
          // The tab was closed while the new shell was spawning. Do not leak
          // the session a strip will never show; best-effort, detached.
          withTimeout(
            bb.sdk.terminals.close({
              terminalId: restarted.terminalId,
              mode: "force",
            }),
            SDK_TIMEOUT_MS,
            "terminals.close",
          ).catch(() => {});
          throw new Error("That tab is no longer open.");
        }
        const finalName = stored[index]!.name ?? null;
        if (finalName !== initialCustomName) {
          concurrentRename = finalName;
        }
        // Replace in place so the tab keeps its position — and its name.
        stored[index] = { ...stored[index]!, terminalId: restarted.terminalId };
        await bb.storage.kv.set(TABS_KEY, stored);
        const storedActive = await bb.storage.kv.get<string>(ACTIVE_TAB_KEY);
        if (storedActive === terminalId) {
          await bb.storage.kv.set(ACTIVE_TAB_KEY, restarted.terminalId);
        }
        forgetTab(terminalId);
        const tabWithMeta: Tab = {
          ...restarted,
          label: stored[index]!.label ?? restarted.label,
          hostName: stored[index]!.hostName ?? restarted.hostName,
          customName: finalName,
        };
        lastKnownTabs.set(restarted.terminalId, tabWithMeta);
        rememberStatus(restarted.terminalId, restarted.status, restarted.exitCode);
        const revision = await bumpRevision();
        const snap = await snapshot(signal);
        publishTabs(revision);
        return { snapshot: snap, restarted: tabWithMeta };
      });
      if (concurrentRename !== undefined) {
        withTimeout(
          bb.sdk.terminals.rename({
            terminalId: restarted.terminalId,
            title:
              concurrentRename ??
              defaultTitle(response.restarted.label, response.restarted.hostName),
          }),
          SDK_TIMEOUT_MS,
          "terminals.rename",
        ).catch(() => {});
      }
      return response;
    },

    async read({ terminalId, sinceSeq, replay }, context) {
      const signal = context?.experimental_signal;
      try {
        const output = await withSdkSignal(
          (reqSignal) =>
            bb.sdk.terminals.output({
              terminalId,
              sinceSeq,
              ...(replay === true ? { tailBytes: REPLAY_TAIL_BYTES } : {}),
              signal: reqSignal,
            }),
          SDK_TIMEOUT_MS,
          "terminals.output",
          signal,
        );
        if (output.chunks.length > 0) {
          // Bytes are flowing, so the shell is alive by definition.
          rememberStatus(terminalId, "running", null);
          return { ...output, status: null, exitCode: null };
        }
        // This is the hot polling path — every idle window polls it at up to
        // ~3Hz — so the status round trip runs at most once per TTL rather
        // than doubling every poll against a possibly-remote host.
        const cached = statusCache.get(terminalId);
        if (cached !== undefined) {
          return { ...output, status: cached.status, exitCode: cached.exitCode };
        }
        const session = await withSdkSignal(
          (reqSignal) => bb.sdk.terminals.get({ terminalId, signal: reqSignal }),
          SDK_TIMEOUT_MS,
          "terminals.get",
          signal,
        );
        rememberStatus(terminalId, session.status, session.exitCode);
        if (!isLiveStatus(session.status)) {
          // The next snapshot must see this die and prune the tab.
          lastVerifiedAt = 0;
        }
        return {
          ...output,
          status: session.status,
          exitCode: session.exitCode,
        };
      } catch (error) {
        if (
          error instanceof SdkTimeoutError ||
          signal?.aborted ||
          isAbortLikeError(error)
        ) {
          // Slow host or disconnected caller, not a dead session. Report no
          // progress without poisoning statusCache or invalidating verification.
          return {
            chunks: [],
            nextSeq: sinceSeq,
            truncated: false,
            status: null,
            exitCode: null,
          };
        }
        // The session was closed out from under us. Report it instead of
        // throwing so the window can offer a restart.
        rememberStatus(terminalId, "gone", null);
        lastVerifiedAt = 0;
        return {
          chunks: [],
          nextSeq: sinceSeq,
          truncated: false,
          status: "gone",
          exitCode: null,
        };
      }
    },

    async write({ terminalId, dataBase64 }) {
      await withTimeout(
        bb.sdk.terminals.input({ terminalId, dataBase64 }),
        SDK_TIMEOUT_MS,
        "terminals.input",
      );
      return { ok: true };
    },

    async resize({ terminalId, cols, rows }) {
      await withTimeout(
        bb.sdk.terminals.resize({ terminalId, cols, rows }),
        SDK_TIMEOUT_MS,
        "terminals.resize",
      );
      return { ok: true };
    },
  });
}
