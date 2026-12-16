#!/usr/bin/env node
// Copies the built extension (dist/, including the packaged
// node_modules/classic-level win32-x64 N-API prebuild, + info.json) into
// Vortex's local plugins folder for manual testing. Run `pnpm run build`
// first — plain `tsup` output alone is NOT installable (no classic-level),
// and this script now refuses to install such a partial dist/.
// Set VORTEX_PLUGIN_TARGET_DIR to install into an explicit folder instead
// of %APPDATA%\vortex\plugins\<id> (e.g. a temp dir for a layout test).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");
if (!existsSync(dist)) {
  console.error("dist/ not found — run `pnpm run build` first.");
  process.exit(1);
}

const classicLevelPkg = path.join(dist, "node_modules", "classic-level", "package.json");
const classicLevelPrebuild = path.join(
  dist,
  "node_modules",
  "classic-level",
  "prebuilds",
  "win32-x64",
  "classic-level.node",
);
if (!existsSync(classicLevelPkg) || !existsSync(classicLevelPrebuild)) {
  console.error(
    "dist/node_modules/classic-level is missing its win32-x64 prebuild — " +
      "run `pnpm run build` (tsup + scripts/package-classic-level.mjs), not tsup alone.",
  );
  process.exit(1);
}

const info = JSON.parse(readFileSync(path.join(root, "info.json"), "utf8"));
// Matches installExtension.ts's own precedence (extensionInfo?.id ?? archive basename) —
// info.json's `id` is what decides the stable plugins/ folder name across real installs,
// so this has to agree with it rather than always deriving from `name`.
const pluginId = info.id ?? info.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
let target = process.env.VORTEX_PLUGIN_TARGET_DIR;
if (!target) {
  if (!process.env.APPDATA) {
    console.error(
      "APPDATA is not set — set VORTEX_PLUGIN_TARGET_DIR to the target plugin folder instead.",
    );
    process.exit(1);
  }
  target = path.join(process.env.APPDATA, "vortex", "plugins", pluginId);
}

mkdirSync(target, { recursive: true });
// Clear any previously installed node_modules first so a stale native
// prebuild from an older install can never shadow the packaged one.
rmSync(path.join(target, "node_modules"), { recursive: true, force: true });
cpSync(dist, target, { recursive: true });
cpSync(path.join(root, "info.json"), path.join(target, "info.json"));

console.log(`Installed to ${target}`);
console.log("Restart Vortex (or reload extensions) to pick it up.");
