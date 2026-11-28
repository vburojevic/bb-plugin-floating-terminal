import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

interface FakeSession {
  id: string;
  hostId: string;
  initialCwd: string;
  title: string;
  status: string;
  exitCode: number | null;
  chunks: Array<{ seq: number; dataBase64: string }>;
  nextSeq: number;
}

interface SetupOptions {
  hosts?: ReturnType<typeof makeHostResponse>[];
  projects?: Array<{
    id: string;
    name: string;
    sources: Array<{ hostId: string; path: string; isDefault?: boolean }>;
  }>;
  threads?: Record<string, { environmentId: string | null }>;
  environments?: Record<
    string,
    {
      id: string;
      hostId: string;
      path: string | null;
      status: string;
      name: string | null;
      branchName: string | null;
    }
  >;
}

async function setupServer(options: SetupOptions = {}) {
  const hosts = options.hosts ?? [
    makeHostResponse({ id: "host-mac", name: "MacBook", status: "connected" }),
    makeHostResponse({ id: "host-mini", name: "Mini", status: "connected" }),
  ];
  const projects = options.projects ?? [
    {
      id: "proj-1",
      name: "Alpha",
      sources: [
        { hostId: "host-mac", path: "/Users/dev/alpha", isDefault: true },
        { hostId: "host-mini", path: "/srv/dev/alpha", isDefault: false },
      ],
    },
  ];
  const sessions = new Map<string, FakeSession>();
  let nextTerminalNumber = 1;

  const { bb, harness } = createFakePluginHost({
    pluginId: "floating-terminal",
    sdk: {
      hosts: {
        list: async () => hosts,
      },
      projects: {
        list: async () => projects,
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = options.threads?.[threadId];
          if (thread === undefined) throw new Error("thread_not_found");
          return thread;
        },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const env = options.environments?.[environmentId];
          if (env === undefined) throw new Error("environment_not_found");
          return env;
        },
      },
      terminals: {
        create: async (args: {
          scope: { kind: string; hostId: string; cwd: string | null };
          title?: string;
        }) => {
          const id = `term-${nextTerminalNumber++}`;
          const session: FakeSession = {
            id,
            hostId: args.scope.hostId,
            initialCwd: args.scope.cwd ?? "/Users/dev",
            title: args.title ?? "Shell",
            status: "running",
            exitCode: null,
            chunks: [],
            nextSeq: 0,
          };
          sessions.set(id, session);
          return session;
        },
        get: async ({ terminalId }: { terminalId: string }) => {
          const session = sessions.get(terminalId);
          if (session === undefined) throw new Error("terminal_not_found");
          return session;
        },
        close: async ({ terminalId }: { terminalId: string }) => {
          sessions.delete(terminalId);
          return { ok: true };
        },
        rename: async ({
          terminalId,
          title,
        }: {
          terminalId: string;
          title: string;
        }) => {
          const session = sessions.get(terminalId);
          if (session === undefined) throw new Error("terminal_not_found");
          session.title = title;
          return session;
        },
        output: async ({
          terminalId,
          sinceSeq,
        }: {
          terminalId: string;
          sinceSeq: number;
        }) => {
          const session = sessions.get(terminalId);
          if (session === undefined) throw new Error("terminal_not_found");
          const chunks = session.chunks.filter((chunk) => chunk.seq >= sinceSeq);
          return {
            chunks,
            nextSeq: session.nextSeq,
            truncated: false,
          };
        },
        input: async ({ terminalId }: { terminalId: string }) => {
          if (!sessions.has(terminalId)) throw new Error("terminal_not_found");
          return { ok: true };
        },
        resize: async ({ terminalId }: { terminalId: string }) => {
          if (!sessions.has(terminalId)) throw new Error("terminal_not_found");
          return { ok: true };
        },
      },
    },
  });

  await plugin(bb);
  return { bb, harness, sessions };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("floating-terminal server", () => {
  it("lists every checkout source of a multi-host project plus one home entry per host", async () => {
    const { harness } = await setupServer();
    try {
      const result = (await harness.behavior.callRpc("init", null)) as {
        scopes: Array<{ key: string; hostId: string; cwd: string | null; kind: string }>;
        prefs: { fontSize: number; shortcutEnabled: boolean };
        snapshot: { tabs: unknown[]; activeTabId: string | null; revision: number };
      };

      expect(result.prefs).toEqual({ fontSize: 13, shortcutEnabled: true });
      expect(result.snapshot).toEqual({ revision: 0, tabs: [], activeTabId: null });
      expect(result.scopes.map((scope) => scope.key)).toEqual([
        "project:proj-1",
        "project:proj-1:host-mini",
        "home:host-mac",
        "home:host-mini",
      ]);
      expect(result.scopes[1]).toMatchObject({
        key: "project:proj-1:host-mini",
        hostId: "host-mini",
        cwd: "/srv/dev/alpha",
        kind: "project",
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("resolves thread worktrees, matches secondary host checkouts, and falls back to project", async () => {
    const { harness } = await setupServer({
      threads: {
        "thr-wt": { environmentId: "env-wt" },
        "thr-mini": { environmentId: "env-mini" },
        "thr-plain": { environmentId: null },
      },
      environments: {
        "env-wt": {
          id: "env-wt",
          hostId: "host-mac",
          path: "/Users/dev/.wt/feat-login",
          status: "ready",
          name: null,
          branchName: "bb/login-flow",
        },
        "env-mini": {
          id: "env-mini",
          hostId: "host-mini",
          path: "/srv/dev/alpha",
          status: "ready",
          name: null,
          branchName: "main",
        },
      },
    });
    try {
      const wt = (await harness.behavior.callRpc("context", {
        projectId: "proj-1",
        threadId: "thr-wt",
      })) as { here: { key: string; kind: string; label: string } | null };
      expect(wt.here).toMatchObject({
        key: "env:env-wt",
        kind: "worktree",
        label: "login-flow",
      });

      const mini = (await harness.behavior.callRpc("context", {
        projectId: "proj-1",
        threadId: "thr-mini",
      })) as { here: { key: string; kind: string; hostId: string } | null };
      expect(mini.here).toMatchObject({
        key: "project:proj-1:host-mini",
        kind: "project",
        hostId: "host-mini",
      });

      const fallback = (await harness.behavior.callRpc("context", {
        projectId: "proj-1",
        threadId: "thr-missing",
      })) as { here: { key: string } | null };
      expect(fallback.here?.key).toBe("project:proj-1");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("validates setActiveTab, serializes mutations, and publishes realtime tab revisions", async () => {
    const { harness } = await setupServer();
    try {
      const open1 = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1",
        cols: 100,
        rows: 30,
      })) as {
        opened: { terminalId: string };
        snapshot: { revision: number; tabs: Array<{ terminalId: string }>; activeTabId: string };
      };
      const open2 = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1:host-mini",
        cols: 100,
        rows: 30,
      })) as {
        opened: { terminalId: string };
        snapshot: { revision: number; tabs: Array<{ terminalId: string }>; activeTabId: string };
      };

      expect(open2.snapshot.tabs.map((tab) => tab.terminalId)).toEqual([
        open1.opened.terminalId,
        open2.opened.terminalId,
      ]);
      expect(open2.snapshot.revision).toBeGreaterThan(open1.snapshot.revision);

      // setActiveTab accepts open tabs and rejects unknown/stale ids.
      expect(
        await harness.behavior.callRpc("setActiveTab", {
          terminalId: open1.opened.terminalId,
        }),
      ).toEqual({ ok: true });
      expect(
        await harness.behavior.callRpc("setActiveTab", { terminalId: "term-ghost" }),
      ).toEqual({ ok: false });

      // No-op move does not bump revision or emit realtime.
      const beforeNoOpSignals = harness.inspection.realtimeSignals.length;
      const noOpMove = (await harness.behavior.callRpc("moveTab", {
        terminalId: open1.opened.terminalId,
        toIndex: 0,
      })) as { snapshot: { revision: number } };
      expect(noOpMove.snapshot.revision).toBe(open2.snapshot.revision);
      expect(harness.inspection.realtimeSignals.length).toBe(beforeNoOpSignals);

      // Real move reorders tabs, bumps revision, and publishes.
      const moved = (await harness.behavior.callRpc("moveTab", {
        terminalId: open1.opened.terminalId,
        toIndex: 1,
      })) as { snapshot: { revision: number; tabs: Array<{ terminalId: string }> } };
      expect(moved.snapshot.tabs.map((tab) => tab.terminalId)).toEqual([
        open2.opened.terminalId,
        open1.opened.terminalId,
      ]);
      expect(moved.snapshot.revision).toBe(open2.snapshot.revision + 1);

      // Close removes tab and publishes.
      const closed = (await harness.behavior.callRpc("closeTab", {
        terminalId: open1.opened.terminalId,
      })) as { snapshot: { revision: number; tabs: Array<{ terminalId: string }>; activeTabId: string } };
      expect(closed.snapshot.tabs.map((tab) => tab.terminalId)).toEqual([
        open2.opened.terminalId,
      ]);
      expect(closed.snapshot.activeTabId).toBe(open2.opened.terminalId);

      // Closed tab is now rejected by setActiveTab.
      expect(
        await harness.behavior.callRpc("setActiveTab", {
          terminalId: open1.opened.terminalId,
        }),
      ).toEqual({ ok: false });

      const tabSignals = harness.inspection.realtimeSignals.filter(
        (signal) => signal.channel === "tabs",
      );
      expect(tabSignals.map((signal) => signal.payload)).toEqual([
        { revision: open1.snapshot.revision },
        { revision: open2.snapshot.revision },
        { revision: moved.snapshot.revision },
        { revision: closed.snapshot.revision },
      ]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("preserves customName on bb session after restartTab and blocks OSC overwrites", async () => {
    const { harness, sessions } = await setupServer();
    try {
      const opened = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1",
        cols: 80,
        rows: 24,
      })) as { opened: { terminalId: string } };

      const named = (await harness.behavior.callRpc("nameTab", {
        terminalId: opened.opened.terminalId,
        name: "  API   server  ",
      })) as { snapshot: { tabs: Array<{ customName: string | null }> } };
      expect(named.snapshot.tabs[0]?.customName).toBe("API server");

      // Shell OSC title cannot overwrite a user-named tab.
      const afterOsc = (await harness.behavior.callRpc("renameTab", {
        terminalId: opened.opened.terminalId,
        title: "vim",
      })) as { snapshot: { tabs: Array<{ customName: string | null; shellTitle: string | null }> } };
      expect(afterOsc.snapshot.tabs[0]).toMatchObject({
        customName: "API server",
        shellTitle: null,
      });

      const restarted = (await harness.behavior.callRpc("restartTab", {
        terminalId: opened.opened.terminalId,
        cols: 90,
        rows: 30,
      })) as {
        restarted: { terminalId: string; customName: string | null };
        snapshot: { activeTabId: string };
      };

      expect(restarted.restarted.customName).toBe("API server");
      expect(restarted.snapshot.activeTabId).toBe(restarted.restarted.terminalId);
      expect(sessions.get(restarted.restarted.terminalId)?.title).toBe("API server");

      // Clearing customName >4s after restart with NO intervening init must
      // not let verifiedSnapshot copy the old custom session title into shellTitle (C7).
      vi.useFakeTimers();
      vi.advanceTimersByTime(5_000);
      const cleared = (await harness.behavior.callRpc("nameTab", {
        terminalId: restarted.restarted.terminalId,
        name: null,
      })) as { snapshot: { tabs: Array<{ customName: string | null; shellTitle: string | null }> } };
      expect(cleared.snapshot.tabs[0]).toMatchObject({
        customName: null,
        shellTitle: null,
      });
      await Promise.resolve();
      expect(sessions.get(restarted.restarted.terminalId)?.title).toBe("Alpha · MacBook");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("never prunes live tabs or poisons statusCache when a caller disconnects mid-request (C1, C2)", async () => {
    const { harness } = await setupServer();
    try {
      const opened = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1",
        cols: 80,
        rows: 24,
      })) as { opened: { terminalId: string } };

      // Abort a read request via caller signal -> must NOT poison statusCache with "gone".
      const readController = new AbortController();
      harness.inspection.sdk.stub(
        "terminals.output",
        async ({ signal }: { signal?: AbortSignal }) => {
          readController.abort();
          expect(signal?.aborted).toBe(true);
          throw new DOMException("Aborted", "AbortError");
        },
      );
      const abortedRead = (await harness.behavior.callRpc(
        "read",
        { terminalId: opened.opened.terminalId, sinceSeq: 0 },
        { signal: readController.signal },
      )) as { status: string | null };
      expect(abortedRead.status).toBeNull();

      // Next healthy idle read sees running, not poisoned "gone".
      harness.inspection.sdk.stub("terminals.output", async () => ({
        chunks: [],
        nextSeq: 0,
        truncated: false,
      }));
      const healthyRead = (await harness.behavior.callRpc("read", {
        terminalId: opened.opened.terminalId,
        sinceSeq: 0,
      })) as { status: string | null };
      expect(healthyRead.status).toBe("running");

      // Abort verifiedSnapshot via caller signal -> must NOT prune live tabs from kv.
      vi.useFakeTimers();
      vi.advanceTimersByTime(5_000);
      const initController = new AbortController();
      const origGet = harness.inspection.sdk.stub.bind(harness.inspection.sdk);
      origGet("terminals.get", async ({ signal }: { signal?: AbortSignal }) => {
        initController.abort();
        expect(signal?.aborted).toBe(true);
        throw new DOMException("Aborted", "AbortError");
      });
      await expect(
        harness.behavior.callRpc("init", null, { signal: initController.signal }),
      ).rejects.toThrow();

      // Restore healthy terminals.get and confirm the tab is still persisted in kv.
      origGet("terminals.get", async () => ({
        id: opened.opened.terminalId,
        hostId: "host-mac",
        initialCwd: "/Users/dev/alpha",
        title: "Alpha · MacBook",
        status: "running",
        exitCode: null,
      }));
      const afterAbort = (await harness.behavior.callRpc("init", null)) as {
        snapshot: { tabs: Array<{ terminalId: string }> };
      };
      expect(afterAbort.snapshot.tabs.map((tab) => tab.terminalId)).toEqual([
        opened.opened.terminalId,
      ]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("keeps canonical project:<id> key even when a duplicate non-default source precedes defaultSource (C8)", async () => {
    const { harness } = await setupServer({
      projects: [
        {
          id: "proj-dup",
          name: "Dup",
          sources: [
            { hostId: "host-mac", path: "/Users/dev/dup", isDefault: false },
            { hostId: "host-mac", path: "/Users/dev/dup", isDefault: true },
          ],
        },
      ],
    });
    try {
      const init = (await harness.behavior.callRpc("init", null)) as {
        scopes: Array<{ key: string }>;
      };
      expect(init.scopes.map((scope) => scope.key)).toContain("project:proj-dup");
      const ctx = (await harness.behavior.callRpc("context", {
        projectId: "proj-dup",
        threadId: null,
      })) as { here: { key: string } | null };
      expect(ctx.here?.key).toBe("project:proj-dup");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("cleans up the newly created PTY when a tab is closed mid-restart", async () => {
    const { harness, sessions } = await setupServer();
    try {
      const opened = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1",
        cols: 80,
        rows: 24,
      })) as { opened: { terminalId: string } };

      let releaseCreate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      harness.inspection.sdk.stub("terminals.create", async () => {
        await createGate;
        const session: FakeSession = {
          id: "term-orphan",
          hostId: "host-mac",
          initialCwd: "/Users/dev/alpha",
          title: "Alpha",
          status: "running",
          exitCode: null,
          chunks: [],
          nextSeq: 0,
        };
        sessions.set(session.id, session);
        return session;
      });

      const restartPromise = harness.behavior.callRpc("restartTab", {
        terminalId: opened.opened.terminalId,
        cols: 80,
        rows: 24,
      });
      // Close the tab while restart's terminals.create is still in flight.
      await harness.behavior.callRpc("closeTab", {
        terminalId: opened.opened.terminalId,
      });
      releaseCreate();

      await expect(restartPromise).rejects.toThrow("That tab is no longer open.");
      // Allow the detached force-close to settle and confirm zero leaked PTYs.
      await Promise.resolve();
      expect(sessions.has("term-orphan")).toBe(false);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("passes AbortSignal to SDK reads and handles timeouts without dropping live tabs", async () => {
    const { harness } = await setupServer();
    try {
      const opened = (await harness.behavior.callRpc("openTab", {
        scopeKey: "project:proj-1",
        cols: 80,
        rows: 24,
      })) as { opened: { terminalId: string } };

      // Verify hosts.list and projects.list received an AbortSignal.
      const hostCallArg = harness.inspection.sdk.callsTo("hosts.list")[0]?.[0] as
        | { signal?: AbortSignal }
        | undefined;
      expect(hostCallArg?.signal).toBeInstanceOf(AbortSignal);

      // Simulate an aborted timeout on terminals.output -> graceful no-op read.
      harness.inspection.sdk.stub("terminals.output", async (args: { signal?: AbortSignal }) => {
        expect(args.signal).toBeInstanceOf(AbortSignal);
        const error = new Error("aborted");
        error.name = "TimeoutError";
        throw error;
      });

      const readRes = (await harness.behavior.callRpc("read", {
        terminalId: opened.opened.terminalId,
        sinceSeq: 5,
      })) as { chunks: unknown[]; nextSeq: number; status: string | null };
      expect(readRes).toEqual({
        chunks: [],
        nextSeq: 5,
        truncated: false,
        status: null,
        exitCode: null,
      });

      // Missing terminal reports status: "gone".
      harness.inspection.sdk.stub("terminals.output", async () => {
        throw new Error("terminal_not_found");
      });
      const goneRes = (await harness.behavior.callRpc("read", {
        terminalId: opened.opened.terminalId,
        sinceSeq: 5,
      })) as { status: string | null };
      expect(goneRes.status).toBe("gone");

      // After read invalidated verification, a timeout on terminals.get keeps the tab alive.
      harness.inspection.sdk.stub("terminals.get", async (args: { signal?: AbortSignal }) => {
        expect(args.signal).toBeInstanceOf(AbortSignal);
        const error = new Error("slow host");
        error.name = "TimeoutError";
        throw error;
      });
      const afterTimeoutInit = (await harness.behavior.callRpc("init", null)) as {
        snapshot: { tabs: Array<{ terminalId: string }> };
      };
      expect(afterTimeoutInit.snapshot.tabs.map((tab) => tab.terminalId)).toEqual([
        opened.opened.terminalId,
      ]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("serves the bundled Nerd Font WOFF2 over local HTTP with versioned immutable and ETag caching", async () => {
    const { harness } = await setupServer();
    try {
      const routes = harness.inspection.registrations.httpRoutes;
      expect(routes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            method: "GET",
            path: "/fonts/nerd-symbols.woff2",
            auth: "local",
          }),
          expect.objectContaining({
            method: "HEAD",
            path: "/fonts/nerd-symbols.woff2",
            auth: "local",
          }),
        ]),
      );

      // Unversioned request gets revalidating cache headers + ETag.
      const getRes = await harness.behavior.fetchHttp("GET", "/fonts/nerd-symbols.woff2");
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe("font/woff2");
      expect(getRes.headers.get("cache-control")).toBe(
        "public, max-age=86400, stale-while-revalidate=604800",
      );
      expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
      const etag = getRes.headers.get("etag");
      expect(etag).toMatch(/^"[0-9a-f]{16}"$/);

      const hash = etag!.slice(1, 9);
      const versionedRes = await harness.behavior.fetchHttp(
        "GET",
        `/fonts/nerd-symbols.woff2?v=${hash}`,
      );
      expect(versionedRes.status).toBe(200);
      expect(versionedRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );

      const bytes = new Uint8Array(await getRes.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(100_000);
      // WOFF2 binary signature: "wOF2".
      expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("wOF2");

      const headRoute = routes.find(
        (route) => route.method === "HEAD" && route.path === "/fonts/nerd-symbols.woff2",
      );
      expect(headRoute).toBeDefined();
      const headRes = await headRoute!.handler({
        req: { header: () => undefined, query: (k: string) => (k === "v" ? hash : undefined) },
      } as never);
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(headRes.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      const notModified = await harness.behavior.fetchHttp(
        "GET",
        "/fonts/nerd-symbols.woff2",
        { headers: { "if-none-match": `W/${etag}` } },
      );
      expect(notModified.status).toBe(304);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("stays strictly inside the public @get-bb/plugin-sdk boundary", () => {
    const packageRoot = fileURLToPath(new URL(".", import.meta.url));
    const scan = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^@\//,
        /^react($|\/)/,
        /^react-dom($|\/)/,
        /^@xterm\//,
        /^@radix-ui\//,
        /^@testing-library\//,
        /^(cmdk|vaul|sonner|class-variance-authority|clsx|tailwind-merge|playwright|rolldown|vitest\/config)$/,
      ],
    });
    expect(scan.privateDependencies).toEqual([]);
    // Allow only the single intentional computed import that loads our prebuilt
    // HTTP lazy chunk from /c/<file>; every other dynamic or private import fails.
    const unexpected = scan.violations.filter(
      (v) =>
        !(
          v.file === "lib/pump-chunk.ts" &&
          v.reason === "dynamic-specifier" &&
          v.specifier.includes("pumpChunkUrl()")
        ),
    );
    expect(unexpected).toEqual([]);
  });
});
