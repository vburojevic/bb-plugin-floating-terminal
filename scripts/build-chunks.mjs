#!/usr/bin/env node
// Builds on-demand frontend chunks into dist/lazy/ with a manifest and
// precompressed .br/.gz siblings. Uses dist/lazy/ (not dist/chunks/) so
// bb's plugin-build never deletes these prebuilt chunks. Run before
// `bb plugin build` whenever a chunk or font changes, and commit dist/lazy/.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { rolldown } from "rolldown";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist", "lazy");
const ENTRIES = {
  pump: join(root, "chunks", "pump.ts"),
};
const FORBIDDEN = [
  /node_modules\/react\//,
  /node_modules\/react-dom\//,
  /node_modules\/scheduler\//,
  /node_modules\/@get-bb\//,
];

const fontBytes = await readFile(join(root, "fonts", "nerd-symbols.woff2"));
const fontHash = createHash("sha256").update(fontBytes).digest("hex").slice(0, 8);

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const bundle = await rolldown({
  cwd: root,
  input: ENTRIES,
  platform: "browser",
  resolve: {
    alias: { "@": root },
  },
  transform: {
    define: {
      "process.env.NODE_ENV": '"production"',
      __BB_FT_FONT_HASH__: JSON.stringify(fontHash),
    },
  },
});

const { output } = await bundle.write({
  dir: outdir,
  format: "es",
  entryFileNames: "[name]-[hash].js",
  chunkFileNames: "[name]-[hash].js",
  minify: true,
  comments: { legal: false, annotation: false, jsdoc: false },
});
await bundle.close();

const manifest = {
  files: {},
  entries: {},
  fonts: {
    "nerd-symbols.woff2": fontHash,
  },
};
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

for (const item of output) {
  if (item.type !== "chunk") continue;
  for (const modId of Object.keys(item.modules)) {
    if (FORBIDDEN.some((re) => re.test(modId))) {
      throw new Error(`chunk ${item.fileName} bundled forbidden module ${modId}`);
    }
  }
  const file = basename(item.fileName);
  const full = join(outdir, file);
  const bytes = await readFile(full);
  const br = brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const gz = gzipSync(bytes, { level: 9 });
  await writeFile(`${full}.br`, br);
  await writeFile(`${full}.gz`, gz);
  manifest.files[file] = bytes.length;
  if (item.isEntry) {
    manifest.entries[item.name] = file;
  }
  console.log(
    `${file.padEnd(28)} ${kb(bytes.length).padStart(10)}  gz ${kb(gz.length).padStart(9)}  br ${kb(br.length).padStart(9)}`,
  );
}

await writeFile(
  join(outdir, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
