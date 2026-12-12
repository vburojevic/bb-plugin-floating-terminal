// Run the mobile pass across the form factors that actually change behaviour:
// the narrowest phone in common use, a tall Android, the iOS engine, a tablet
// (over the compact breakpoint, so it must stay a window) and a desktop, where
// + opens a menu over the window rather than a drawer.
import { spawnSync } from "node:child_process";

const MATRIX = [
  ["chromium", "Galaxy S9+"],
  ["chromium", "iPhone 14 Pro"],
  ["chromium", "Pixel 7"],
  ["webkit", "iPhone 14 Pro"],
  ["chromium", "iPad Pro 11"],
  ["chromium", "Desktop Chrome"],
];

// Each device starts from the shells that were open before the matrix, and
// from nothing else. A device that fails, or crashes, before closing the shell
// it opened would otherwise hand it to the next one, which then takes the
// "shells already open" path and fails checks that have nothing to do with it.
// Shells that were already open stay: they are not this run's to close.
const APP = process.env.BB_APP_URL ?? "http://localhost:38886";

/** One Floating Terminal RPC over bb's HTTP API. */
async function rpc(method, input) {
  const response = await fetch(`${APP}/api/v1/plugins/floating-terminal/rpc/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.ok !== true)
    throw new Error(`${method}: HTTP ${response.status} ${JSON.stringify(body?.error ?? body)}`);
  return body.result;
}

const openTabs = async () => (await rpc("init", null)).snapshot.tabs.map((tab) => tab.terminalId);
const before = new Set(await openTabs());

/** Close, tab and shell, whatever a device left open; returns how many. */
async function closeLeftovers() {
  const left = (await openTabs()).filter((id) => !before.has(id));
  for (const terminalId of left) await rpc("closeTab", { terminalId });
  return left.length;
}

let failed = 0;
for (const [engine, device] of MATRIX) {
  const run = spawnSync("node", ["tests/mobile-e2e.mjs", engine, device], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  process.stdout.write(run.stdout ?? "");
  if (run.status !== 0) failed += 1;
  const closed = await closeLeftovers();
  if (closed > 0) console.log(`  closed ${closed} shell(s) ${engine} / ${device} left open`);
}
process.exit(failed === 0 ? 0 : 1);
