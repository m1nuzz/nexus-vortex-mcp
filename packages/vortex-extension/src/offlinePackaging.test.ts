import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { classicLevelFromModule } from "./offlineState";

// Packaged-layout proof: `pnpm run build` must leave a plugin folder whose
// index.js can resolve (and, on win32-x64, load) classic-level from its own
// node_modules — the exact layout install-local.mjs produces in
// %APPDATA%\vortex\plugins\vortex-mcp (dist/ flattened to the plugin root,
// dist/node_modules/ beside index.js). This simulates that layout in a temp
// dir; it intentionally does not need a built dist/ or a running Vortex.
const rootDir = import.meta.dirname ? path.resolve(import.meta.dirname, "..") : process.cwd();
const scriptPath = path.join(rootDir, "scripts", "package-classic-level.mjs");

let tmpRoot: string | undefined;
let pluginDir: string | undefined;
let pluginNodeModules: string | undefined;
let pluginIndex: string | undefined;
let scriptResult: ReturnType<typeof spawnSync> | undefined;
const dbDirs: string[] = [];

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), "vortex-plugin-layout-"));
  pluginDir = path.join(tmpRoot, "plugin");
  pluginNodeModules = path.join(pluginDir, "node_modules");
  pluginIndex = path.join(pluginDir, "index.js");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(pluginIndex, "module.exports = {};\n");
  scriptResult = spawnSync(process.execPath, [scriptPath, pluginNodeModules], {
    encoding: "utf8",
    timeout: 60_000,
  });
}, 60_000);

afterAll(async () => {
  // Best-effort: on Windows the loaded classic-level.node stays locked
  // until this worker exits, so the packaged tree may resist deletion —
  // same tolerance as offlineState.test.ts's temp-dir cleanup.
  for (const dir of dbDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("packaged classic-level layout (scripts/package-classic-level.mjs)", () => {
  it("packaging script succeeds", () => {
    expect(scriptResult?.status, scriptResult?.stderr?.toString()).toBe(0);
    expect(scriptResult?.stdout?.toString()).toContain("win32-x64");
  });

  it("ships the win32-x64 N-API prebuild and only that prebuild", () => {
    const prebuildsDir = path.join(pluginNodeModules!, "classic-level", "prebuilds");
    expect(readdirSync(prebuildsDir)).toEqual(["win32-x64"]);
    const prebuild = path.join(prebuildsDir, "win32-x64", "classic-level.node");
    expect(existsSync(prebuild)).toBe(true);
    expect(statSync(prebuild).size).toBeGreaterThan(100_000);
    // LevelDB C++ sources are build-time only and must not ship.
    expect(existsSync(path.join(pluginNodeModules!, "classic-level", "deps"))).toBe(false);
  });

  it("ships classic-level plus its runtime dependency closure, flattened", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(pluginNodeModules!, "classic-level", "package.json"), "utf8"),
    ) as { version: string };
    expect(manifest.version).toBe("3.0.0");
    // abstract-level's own deps (buffer, level-transcoder, ...) included:
    // classic-level's index.js cannot load without them.
    for (const name of [
      "abstract-level",
      "module-error",
      "node-gyp-build",
      "buffer",
      "is-buffer",
      "level-supports",
      "level-transcoder",
      "maybe-combine-errors",
      "base64-js",
      "ieee754",
    ]) {
      expect(
        existsSync(path.join(pluginNodeModules!, name, "package.json")),
        `${name} should be packaged`,
      ).toBe(true);
    }
  });

  it("resolves classic-level from a plugin-root index.js (installed layout)", () => {
    const requireFromPlugin = createRequire(pluginIndex!);
    const resolved = requireFromPlugin.resolve("classic-level");
    expect(realpathSync(resolved)).toBe(
      realpathSync(path.join(pluginNodeModules!, "classic-level", "index.js")),
    );
  });

  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "loads the packaged native binding and round-trips a LevelDB",
    async () => {
      const requireFromPlugin = createRequire(pluginIndex!);
      const resolved = requireFromPlugin.resolve("classic-level");

      // require path (what plain CJS resolution inside Vortex gives us)
      const { ClassicLevel } = requireFromPlugin("classic-level") as {
        ClassicLevel: new (
          location: string,
          options: { keyEncoding: string; valueEncoding: string },
        ) => {
          open(): Promise<void>;
          close(): Promise<void>;
          put(key: string, value: string): Promise<void>;
          get(key: string): Promise<string | undefined>;
          iterator(options: Record<string, unknown>): AsyncIterable<[string, string]>;
        };
      };
      const dbDir = mkdtempSync(path.join(os.tmpdir(), "vortex-packaged-db-"));
      dbDirs.push(dbDir);
      const db = new ClassicLevel(dbDir, { keyEncoding: "utf8", valueEncoding: "utf8" });
      await db.open();
      await db.put("persistent###mods###skyrimse###m1###state", JSON.stringify("installed"));
      expect(await db.get("persistent###mods###skyrimse###m1###state")).toBe(
        JSON.stringify("installed"),
      );
      const seen: Array<[string, string]> = [];
      for await (const entry of db.iterator({})) {
        seen.push(entry);
      }
      expect(seen).toHaveLength(1);
      await db.close();

      // dynamic-import path (what offlineState.ts actually uses, including
      // its explicit-file fallback normalization)
      const mod: unknown = await import(pathToFileURL(resolved).href);
      const Imported = classicLevelFromModule(mod);
      expect(typeof Imported).toBe("function");
    },
    30_000,
  );
});
