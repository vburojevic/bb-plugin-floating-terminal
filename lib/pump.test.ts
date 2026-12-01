// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";

interface MockLine {
  isWrapped: boolean;
  text: string;
}

const mocks = vi.hoisted(() => {
  const terminals: MockTerminal[] = [];
  const webglAddons: MockWebglAddon[] = [];
  const sockets: MockWebSocket[] = [];

  class MockTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    element: HTMLElement | null = null;
    unicode = { activeVersion: "6" };
    modes = { applicationCursorKeysMode: false, bracketedPasteMode: true };
    lines: MockLine[] = [];
    buffer: {
      active: {
        type: "normal" | "alternate";
        viewportY: number;
        baseY: number;
        readonly length: number;
        getLine: (row: number) => { isWrapped: boolean; translateToString: (trimRight: boolean) => string } | undefined;
      };
    };
    writes: Array<{ data: unknown; callback?: () => void }> = [];
    resetCount = 0;
    disposed = false;
    loadedAddons: unknown[] = [];
    selection = "";
    keyHandler: (event: KeyboardEvent) => boolean = () => true;

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      const self = this;
      this.buffer = {
        active: {
          type: "normal",
          viewportY: 0,
          baseY: 0,
          get length() {
            return self.lines.length;
          },
          getLine(row: number) {
            const entry = self.lines[row];
            if (entry === undefined) return undefined;
            return {
              isWrapped: entry.isWrapped,
              translateToString: (trimRight: boolean) =>
                trimRight ? entry.text.replace(/\s+$/, "") : entry.text,
            };
          },
        },
      };
      terminals.push(this);
    }

    loadAddon(addon: unknown) {
      this.loadedAddons.push(addon);
    }
    open(container: HTMLElement) {
      this.element = container;
    }
    write(data: unknown, callback?: () => void) {
      this.writes.push({ data, callback });
    }
    flushWrites() {
      const pending = this.writes.splice(0, this.writes.length);
      for (const entry of pending) entry.callback?.();
    }
    reset() {
      this.resetCount += 1;
    }
    clear() {}
    clearTextureAtlas() {}
    scrollToBottom() {}
    scrollLines() {}
    focus() {}
    blur() {}
    paste() {}
    hasSelection() {
      return this.selection !== "";
    }
    getSelection() {
      return this.selection;
    }
    clearSelection() {}
    selectAll() {}
    onScroll() {
      return { dispose: () => {} };
    }
    onWriteParsed() {
      return { dispose: () => {} };
    }
    onBell() {
      return { dispose: () => {} };
    }
    onSelectionChange() {
      return { dispose: () => {} };
    }
    onTitleChange() {
      return { dispose: () => {} };
    }
    onData() {
      return { dispose: () => {} };
    }
    onResize() {
      return { dispose: () => {} };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    dispose() {
      this.disposed = true;
    }
  }

  class MockWebglAddon {
    disposed = false;
    contextLost = false;
    private lossHandler: (() => void) | null = null;
    _renderer = {
      _gl: {
        getExtension: (name: string) =>
          name === "WEBGL_lose_context"
            ? {
                loseContext: () => {
                  this.contextLost = true;
                },
              }
            : null,
      },
    };
    constructor() {
      webglAddons.push(this);
    }
    onContextLoss(handler: () => void) {
      this.lossHandler = handler;
      return {
        dispose: () => {
          this.lossHandler = null;
        },
      };
    }
    triggerContextLoss() {
      this.lossHandler?.();
    }
    dispose() {
      this.disposed = true;
    }
  }

  class MockWebSocket {
    readonly url: string;
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    closed = false;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw) as Record<string, unknown>);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    receive(payload: unknown) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    drop() {
      this.readyState = 3;
      this.onclose?.({});
    }
  }

  return { terminals, webglAddons, sockets, MockTerminal, MockWebglAddon, MockWebSocket };
});

vi.mock("@xterm/xterm", () => ({
  Terminal: mocks.MockTerminal,
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
    fit() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    onDidChangeResults() {
      return { dispose: () => {} };
    }
    findNext() {}
    findPrevious() {}
    clearDecorations() {}
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class {},
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {},
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: mocks.MockWebglAddon,
}));
vi.mock("./symbol-font", () => ({
  SYMBOL_FAMILY: '"BB FT Nerd Symbols"',
  warmSymbolFont: vi.fn(),
}));
vi.mock("./late-ime-input", () => ({
  forwardLateImeInput: () => ({ dispose: () => {} }),
}));

import { TerminalPump } from "./pump";

const originalWebSocket = globalThis.WebSocket;
const originalGetContext = HTMLCanvasElement.prototype.getContext;

function makeRpc() {
  return {
    call: vi.fn(async (method: string) => {
      if (method === "read") {
        return { chunks: [], nextSeq: 0, truncated: false, status: "running", exitCode: null };
      }
      return { ok: true };
    }),
  } as unknown as PluginRpcClient<typeof rpcContract> & { call: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  mocks.terminals.length = 0;
  mocks.webglAddons.length = 0;
  mocks.sockets.length = 0;
  (globalThis as { WebSocket: unknown }).WebSocket = mocks.MockWebSocket;
  // Report WebGL2 as available for the active-tab WebGL lifecycle tests.
  HTMLCanvasElement.prototype.getContext = vi.fn((kind: string) => {
    if (kind === "webgl2") {
      return {
        getExtension: () => ({ loseContext: () => {} }),
      } as unknown as WebGL2RenderingContext;
    }
    return null;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  vi.useRealTimers();
  (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  document.body.innerHTML = "";
});

describe("TerminalPump", () => {
  it("pastes on plain Ctrl+V on Mac and preserves native paste and terminal interrupt", () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const pasteFromClipboard = vi.fn();
    const copyText = vi.fn();
    const pump = new TerminalPump({
      container: document.createElement("div"),
      rpc: makeRpc(),
      terminalId: "t1",
      fontSize: 13,
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
      copyText,
      onPasteRequested: pasteFromClipboard,
    });
    try {
      const terminal = mocks.terminals[0]!;
      const key = (key: string, modifiers: KeyboardEventInit) =>
        new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers });
      const paste = key("v", { ctrlKey: true });
      expect(terminal.keyHandler(paste)).toBe(false);
      expect(paste.defaultPrevented).toBe(true);
      expect(pasteFromClipboard).toHaveBeenCalledTimes(1);
      expect(terminal.keyHandler(key("v", { ctrlKey: true, repeat: true }))).toBe(false);
      expect(terminal.keyHandler(key("v", { metaKey: true }))).toBe(true);
      expect(terminal.keyHandler(key("v", { ctrlKey: true, shiftKey: true }))).toBe(true);
      expect(terminal.keyHandler(key("v", { ctrlKey: true, altKey: true }))).toBe(true);
      expect(pasteFromClipboard).toHaveBeenCalledTimes(1);

      expect(terminal.keyHandler(key("c", { ctrlKey: true }))).toBe(true);
      terminal.selection = "remote output";
      expect(terminal.keyHandler(key("c", { ctrlKey: true }))).toBe(false);
      expect(copyText).toHaveBeenCalledWith("remote output");
    } finally {
      platform.mockRestore();
      pump.dispose();
    }
  });

  it("passes Ctrl+V through on Linux", () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onPasteRequested = vi.fn();
    const pump = new TerminalPump({
      container: document.createElement("div"),
      rpc: makeRpc(),
      terminalId: "t1",
      fontSize: 13,
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
      onPasteRequested,
    });
    try {
      const press = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, cancelable: true });
      expect(mocks.terminals[0]!.keyHandler(press)).toBe(true);
      expect(press.defaultPrevented).toBe(false);
      expect(onPasteRequested).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
      pump.dispose();
    }
  });

  it("attaches WebglAddon only while active, detaches on background/paused, and recovers after context loss", () => {
    const container = document.createElement("div");
    const rpc = makeRpc();
    const pump = new TerminalPump({
      container,
      rpc,
      terminalId: "t1",
      fontSize: 13,
      initialMode: "background",
      theme: { background: "#111111", foreground: "#eeeeee" },
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
    });

    // Background mount allocates zero WebGL contexts.
    expect(mocks.webglAddons).toHaveLength(0);

    pump.setMode("active");
    expect(mocks.webglAddons).toHaveLength(1);
    expect(mocks.webglAddons[0]!.disposed).toBe(false);

    // Switching to background releases both the addon and the WebGL2 context.
    pump.setMode("background");
    expect(mocks.webglAddons[0]!.disposed).toBe(true);
    expect(mocks.webglAddons[0]!.contextLost).toBe(true);

    // Returning to active attaches a fresh context; simulated context loss disposes it cleanly.
    pump.setMode("active");
    expect(mocks.webglAddons).toHaveLength(2);
    mocks.webglAddons[1]!.triggerContextLoss();
    expect(mocks.webglAddons[1]!.disposed).toBe(true);
    expect(mocks.webglAddons[1]!.contextLost).toBe(true);

    // Next active transition recovers by attaching a fresh WebGL context.
    pump.setMode("background");
    pump.setMode("active");
    expect(mocks.webglAddons).toHaveLength(3);
    expect(mocks.webglAddons[2]!.disposed).toBe(false);

    // Pausing or disposing detaches cleanly and releases the GL context.
    pump.dispose();
    expect(mocks.webglAddons[2]!.disposed).toBe(true);
    expect(mocks.webglAddons[2]!.contextLost).toBe(true);
  });

  it("opens terminal before attaching WebGL so activate errors stay inside try/catch (C6)", () => {
    const container = document.createElement("div");
    const rpc = makeRpc();
    let openedBeforeLoad = false;
    const origLoadAddon = mocks.MockTerminal.prototype.loadAddon;
    mocks.MockTerminal.prototype.loadAddon = function (addon: unknown) {
      if (addon instanceof mocks.MockWebglAddon) {
        openedBeforeLoad = this.element !== null;
        throw new Error("WebGL2 context creation failed");
      }
      return origLoadAddon.call(this, addon);
    };
    try {
      expect(() => {
        const pump = new TerminalPump({
          container,
          rpc,
          terminalId: "t1",
          fontSize: 13,
          initialMode: "active",
          theme: { background: "#111111", foreground: "#eeeeee" },
          onStatus: vi.fn(),
          onRequestRestart: vi.fn(),
          onToggleRequested: vi.fn(),
        });
        pump.dispose();
      }).not.toThrow();
      expect(openedBeforeLoad).toBe(true);
    } finally {
      mocks.MockTerminal.prototype.loadAddon = origLoadAddon;
    }
  });

  it("clears pending ack timer on unexpected socket close so the replacement socket acks normally (C5)", () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    const rpc = makeRpc();
    const pump = new TerminalPump({
      container,
      rpc,
      terminalId: "t1",
      fontSize: 13,
      initialMode: "active",
      theme: { background: "#111111", foreground: "#eeeeee" },
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
    });

    pump.setMode("background");
    pump.start();
    const sock1 = mocks.sockets[0]!;
    sock1.open();
    sock1.receive({
      type: "attached",
      session: { id: "t1", status: "running", exitCode: null },
      replayStartSeq: 0,
      nextSeq: 0,
    });
    sock1.receive({ type: "output", chunk: { seq: 0, dataBase64: "YQ==" } });
    mocks.terminals[0]!.flushWrites();
    // Drop sock1 while its 25ms ackTimer is armed, then reconnect immediately via setMode("active").
    sock1.drop();
    pump.setMode("active");

    expect(mocks.sockets).toHaveLength(2);
    const sock2 = mocks.sockets[1]!;
    sock2.open();
    sock2.receive({
      type: "attached",
      session: { id: "t1", status: "running", exitCode: null },
      replayStartSeq: 0,
      nextSeq: 1,
    });
    sock2.receive({ type: "output", chunk: { seq: 1, dataBase64: "Yg==" } });
    mocks.terminals[0]!.flushWrites();

    vi.advanceTimersByTime(30);
    expect(sock2.sent.filter((msg) => msg.type === "ack")).toEqual([
      { type: "ack", nextSeq: 2 },
    ]);
    pump.dispose();
  });

  it("coalesces outputAcks=1 ack frames after xterm parses chunks and flushes immediately on burst batches", () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    const rpc = makeRpc();
    const pump = new TerminalPump({
      container,
      rpc,
      terminalId: "t1",
      fontSize: 13,
      initialMode: "active",
      theme: { background: "#111111", foreground: "#eeeeee" },
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
    });

    pump.setMode("active");
    pump.start();

    expect(mocks.sockets).toHaveLength(1);
    const socket = mocks.sockets[0]!;
    expect(socket.url).toContain("/ws/terminals/t1?sinceSeq=0&outputAcks=1");

    socket.open();
    socket.receive({
      type: "attached",
      session: { id: "t1", status: "running", exitCode: null },
      replayStartSeq: 0,
      nextSeq: 0,
    });

    const term = mocks.terminals[0]!;
    socket.receive({ type: "output", chunk: { seq: 0, dataBase64: "YQ==" } });
    socket.receive({ type: "output", chunk: { seq: 1, dataBase64: "Yg==" } });
    socket.receive({ type: "output", chunk: { seq: 2, dataBase64: "Yw==" } });

    // No ack before xterm parses the writes.
    expect(socket.sent.filter((msg) => msg.type === "ack")).toEqual([]);
    term.flushWrites();
    // Still batched under the 25ms coalescing timer.
    expect(socket.sent.filter((msg) => msg.type === "ack")).toEqual([]);

    vi.advanceTimersByTime(25);
    expect(socket.sent.filter((msg) => msg.type === "ack")).toEqual([
      { type: "ack", nextSeq: 3 },
    ]);

    // A burst of 8 chunks flushes immediately on the 8th parsed chunk without waiting 25ms.
    for (let seq = 3; seq < 11; seq += 1) {
      socket.receive({ type: "output", chunk: { seq, dataBase64: "eA==" } });
    }
    term.flushWrites();
    expect(socket.sent.filter((msg) => msg.type === "ack")).toEqual([
      { type: "ack", nextSeq: 3 },
      { type: "ack", nextSeq: 11 },
    ]);

    pump.dispose();
  });

  it("falls back to RPC polling after 3 failed socket attaches and returns to socket on probe", async () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    const rpc = makeRpc();
    const pump = new TerminalPump({
      container,
      rpc,
      terminalId: "t1",
      fontSize: 13,
      initialMode: "active",
      theme: { background: "#111111", foreground: "#eeeeee" },
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
    });

    pump.setMode("active");
    pump.start();

    // Fail 3 consecutive attaches.
    mocks.sockets[0]!.drop();
    vi.advanceTimersByTime(100);
    mocks.sockets[1]!.drop();
    vi.advanceTimersByTime(250);
    mocks.sockets[2]!.drop();

    // Polling replay started immediately after the 3rd failure.
    await Promise.resolve();
    expect(rpc.call).toHaveBeenCalledWith("read", {
      terminalId: "t1",
      sinceSeq: 0,
      replay: true,
    });

    // After 30s, the probe socket opens and attaches, taking over from polling.
    vi.advanceTimersByTime(30_000);
    expect(mocks.sockets).toHaveLength(4);
    const probe = mocks.sockets[3]!;
    probe.open();
    probe.receive({
      type: "attached",
      session: { id: "t1", status: "running", exitCode: null },
      replayStartSeq: 0,
      nextSeq: 0,
    });

    const callsAfterAttach = rpc.call.mock.calls.length;
    vi.advanceTimersByTime(1_000);
    expect(rpc.call.mock.calls.length).toBe(callsAfterAttach);

    pump.dispose();
  });

  it("extracts the last N logical lines in tailText, rejoining wrapped rows and dropping trailing blanks", () => {
    const container = document.createElement("div");
    const rpc = makeRpc();
    const pump = new TerminalPump({
      container,
      rpc,
      terminalId: "t1",
      fontSize: 13,
      initialMode: "background",
      theme: { background: "#111111", foreground: "#eeeeee" },
      onStatus: vi.fn(),
      onRequestRestart: vi.fn(),
      onToggleRequested: vi.fn(),
    });

    const term = mocks.terminals[0]!;
    term.lines = [
      { isWrapped: false, text: "line 1" },
      { isWrapped: false, text: "line 2 part A" },
      { isWrapped: true, text: " part B" },
      { isWrapped: false, text: "line 3   " },
      { isWrapped: false, text: "   " },
      { isWrapped: false, text: "" },
    ];

    expect(pump.tailText(0)).toBe("");
    expect(pump.tailText(2)).toBe("line 2 part A part B\nline 3");
    expect(pump.tailText(10)).toBe("line 1\nline 2 part A part B\nline 3");
    expect(pump.allText()).toBe("line 1\nline 2 part A part B\nline 3");

    pump.dispose();
  });
});
