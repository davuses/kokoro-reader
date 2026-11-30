// Build script: bundles the extension into ./dist (load that folder as an unpacked extension).
import * as esbuild from "esbuild";
import { cp, mkdir, rm, readFile, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const watch = process.argv.includes("--watch");
const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const dist = path.join(root, "dist");

// Curated English voices (top American & British female + male by grade and audition).
const SHIPPED_VOICES = [
  "af_heart",
  "af_bella",
  "af_sarah",
  "bf_emma",
  "bf_isabella",
  "am_michael",
  "am_fenrir",
  "am_puck",
  "bm_george",
  "bm_fable",
];

async function copyStatic() {
  await mkdir(dist, { recursive: true });
  // Dev builds get a unique 4th version component so Chrome treats every build as an update
  // (otherwise it keeps a cached copy of the old service worker script across restarts).
  const manifest = JSON.parse(await readFile(path.join(root, "src/manifest.json"), "utf8"));
  if (process.env.KOKORO_DEV_BUILD) manifest.version = `${manifest.version}.${Math.floor(Date.now() / 1000) % 65535}`;
  await writeFile(path.join(dist, "manifest.json"), JSON.stringify(manifest, null, 2));
  await cp(path.join(root, "src/popup/popup.html"), path.join(dist, "popup/popup.html"));
  await cp(path.join(root, "src/popup/popup.css"), path.join(dist, "popup/popup.css"));
  await cp(path.join(root, "src/options/options.html"), path.join(dist, "options/options.html"));
  await cp(path.join(root, "src/options/options.css"), path.join(dist, "options/options.css"));
  await cp(path.join(root, "src/shared/tokens.css"), path.join(dist, "shared/tokens.css"));
  await cp(path.join(root, "src/fonts"), path.join(dist, "fonts"), { recursive: true });
  await cp(path.join(root, "src/offscreen/offscreen.html"), path.join(dist, "offscreen/offscreen.html"));
  await cp(path.join(root, "src/content/content.css"), path.join(dist, "content.css"));
  await cp(path.join(root, "src/icons"), path.join(dist, "icons"), { recursive: true });

  // ONNX Runtime WASM backend (served from the extension itself, no CDN).
  const ortDir = path.join(root, "node_modules/onnxruntime-web/dist");
  await mkdir(path.join(dist, "ort"), { recursive: true });
  for (const f of [
    "ort-wasm-simd-threaded.jsep.mjs",
    "ort-wasm-simd-threaded.jsep.wasm",
    "ort-wasm-simd-threaded.asyncify.mjs",
    "ort-wasm-simd-threaded.asyncify.wasm",
    "ort-wasm-simd-threaded.mjs",
    "ort-wasm-simd-threaded.wasm",
  ]) {
    if (existsSync(path.join(ortDir, f))) await cp(path.join(ortDir, f), path.join(dist, "ort", f));
  }

  // Voice style vectors (bundled, so voices never need a network round-trip).
  await mkdir(path.join(dist, "voices"), { recursive: true });
  for (const v of SHIPPED_VOICES) {
    await cp(path.join(root, "node_modules/kokoro-js/voices", `${v}.bin`), path.join(dist, "voices", `${v}.bin`));
  }

  // Misaki US/GB lexicons (gzipped, lazy-loaded per language by the worker).
  await mkdir(path.join(dist, "lexicons"), { recursive: true });
  for (const l of ["us.json.gz", "gb.json.gz"]) {
    await cp(path.join(root, "src/engine/lexicons", l), path.join(dist, "lexicons", l));
  }

  // Third-party licenses.
  await mkdir(path.join(dist, "licenses"), { recursive: true });
  await cp(path.join(root, "src/engine/lexicons/MISAKI_LICENSE.txt"), path.join(dist, "licenses/misaki.txt"));
  for (const [pkg, file] of [
    ["kokoro-js", "LICENSE"],
    ["phonemizer", "LICENSE"],
    ["@huggingface/transformers", "LICENSE"],
    ["onnxruntime-web", "LICENSE"],
  ]) {
    const src = path.join(root, "node_modules", pkg, file);
    if (existsSync(src)) await cp(src, path.join(dist, "licenses", `${pkg.replace("/", "_")}.txt`));
  }
}

const common = {
  bundle: true,
  platform: "browser",
  target: ["chrome116"],
  logLevel: "info",
  sourcemap: false,
  legalComments: "none",
  minify: false,
};

const builds = [
  // Service worker (ES module).
  { entryPoints: [path.join(root, "src/background.js")], outfile: path.join(dist, "background.js"), format: "esm" },
  // Content script must be a classic script.
  { entryPoints: [path.join(root, "src/content/content.js")], outfile: path.join(dist, "content.js"), format: "iife" },
  // Offscreen document (audio player + coordinator) and its inference worker.
  { entryPoints: [path.join(root, "src/offscreen/offscreen.js")], outfile: path.join(dist, "offscreen/offscreen.js"), format: "esm" },
  {
    entryPoints: [path.join(root, "src/offscreen/worker.js")],
    outdir: path.join(dist, "offscreen"),
    format: "esm",
    splitting: true,
    minify: true,
    external: [],
    define: { "process.env.NODE_ENV": '"production"' },
  },
  { entryPoints: [path.join(root, "src/popup/popup.js")], outfile: path.join(dist, "popup/popup.js"), format: "esm" },
  { entryPoints: [path.join(root, "src/options/options.js")], outfile: path.join(dist, "options/options.js"), format: "esm" },
];

async function run() {
  await rm(dist, { recursive: true, force: true });
  await copyStatic();
  if (watch) {
    const ctxs = await Promise.all(builds.map((b) => esbuild.context({ ...common, ...b })));
    await Promise.all(ctxs.map((c) => c.watch()));
    console.log("watching…");
  } else {
    await Promise.all(builds.map((b) => esbuild.build({ ...common, ...b })));
    const sizes = [];
    for (const b of builds) {
      const targetFile = b.outfile || path.join(b.outdir, path.basename(b.entryPoints[0]));
      const s = await stat(targetFile);
      sizes.push(`${path.relative(dist, targetFile)}: ${(s.size / 1024).toFixed(0)} KB`);
    }
    console.log(sizes.join("\n"));
    console.log(`\nBuilt → ${dist}`);
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
