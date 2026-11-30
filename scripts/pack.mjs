// Cross-platform release packager for Chrome Web Store uploads.
// Builds ./dist cleanly (production version from src/manifest.json) and zips it into ./release/.
import { execSync } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = path.join(root, "dist");
const releaseDir = path.join(root, "release");

// Run clean production build (never KOKORO_DEV_BUILD)
const env = { ...process.env };
delete env.KOKORO_DEV_BUILD;
execSync("node build.mjs", { cwd: root, stdio: "inherit", env });

const manifest = JSON.parse(await readFile(path.join(dist, "manifest.json"), "utf8"));
const zipName = `kokoro-reader-v${manifest.version}.zip`;
const zipPath = path.join(releaseDir, zipName);

await mkdir(releaseDir, { recursive: true });
await rm(zipPath, { force: true });

if (process.platform === "win32") {
  execSync(
    `powershell -NoProfile -Command "Compress-Archive -Path '${dist}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal"`,
    { stdio: "inherit" },
  );
} else {
  execSync(`zip -r -9 "${zipPath}" .`, { cwd: dist, stdio: "inherit" });
}

const info = await stat(zipPath);
console.log(`\nPacked ${zipName} (${(info.size / 1048576).toFixed(2)} MB) -> ${zipPath}`);
