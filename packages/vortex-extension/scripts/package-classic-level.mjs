#!/usr/bin/env node
// Packages the optional native `classic-level` dependency into the build
// output so the shipped Vortex plugin is self-contained.
//
// Why: tsup keeps `classic-level` external (the JS bundle must not inline a
// native binding), and Vortex only loads this plugin folder — it never runs
// `pnpm install` inside it. Without this step the installed plugin has no
// `node_modules/classic-level` at all, and every `vortex_offline_*` tool
// fails inside Vortex with "classic-level is not available in this runtime".
//
// What: copies classic-level plus its full runtime dependency closure
// (abstract-level, module-error, node-gyp-build, ...) — resolved the way
// Node/pnpm resolve them, then dereferenced — into
// `<dest>/node_modules/<name>/`, flattened. Only the win32-x64 prebuild is
// kept: classic-level 3.x ships node-gyp-build/prebuildify N-API prebuilds
// (`prebuildify --napi`), and the single
// `prebuilds/win32-x64/classic-level.node` loads under both plain Node and
// Electron as long as the runtime's N-API version is new enough — there is
// no per-Electron-ABI binary to pick. (Vortex 2.12.0 ships Electron 45.4.1
// embedding Node 24.22.3 / N-API 10; the prebuild targets N-API from the
// Node 18 line, so it satisfies both.) The other platforms' prebuilds and
// the LevelDB C++ sources under `deps/` are not needed at runtime and are
// dropped to keep the plugin zip small; on a non-win32-x64 Vortex the
// offline tools keep returning the clear `offline_unavailable` error.
//
// Run by `pnpm run build` after tsup (tsup `clean: true` wipes `dist/`
// first, so this must run after it). Manual use:
//   node scripts/package-classic-level.mjs [destNodeModulesDir]
// Default dest is `dist/node_modules`. Fails the build (exit 1) instead of
// silently shipping a broken plugin when classic-level or its win32-x64
// prebuild is missing — e.g. after `pnpm install --no-optional`.
import { cpSync, existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const PREBUILD_REL = path.join("prebuilds", "win32-x64", "classic-level.node");

function fail(message) {
  console.error(`package-classic-level: ${message}`);
  process.exit(1);
}

function resolvePackage(name, fromDir) {
  const requireFrom = createRequire(path.join(fromDir, "package.json"));
  let manifestPath;
  try {
    manifestPath = requireFrom.resolve(`${name}/package.json`);
  } catch {
    fail(
      `cannot resolve "${name}" from ${fromDir} — run \`pnpm install\` (without --no-optional) first.`,
    );
  }
  // Dereference pnpm's symlinks so the copied tree is plain files that
  // survive being zipped/copied into Vortex's plugins folder.
  const realManifest = realpathSync(manifestPath);
  return {
    name,
    dir: path.dirname(realManifest),
    version: JSON.parse(readFileSync(realManifest, "utf8")).version,
  };
}

// Breadth-first runtime dependency closure (classic-level's own
// `dependencies` plus everything they need at runtime). Resolving each dep
// relative to its parent package is what makes this work under pnpm's
// isolated layout, where classic-level's deps are siblings of its real
// directory, not visible from this package's top-level node_modules.
function runtimeClosure() {
  const seen = new Map();
  const queue = [resolvePackage("classic-level", root)];
  while (queue.length > 0) {
    const pkg = queue.shift();
    const existing = seen.get(pkg.name);
    if (existing) {
      if (existing.version !== pkg.version) {
        fail(
          `version conflict for "${pkg.name}": ${existing.version} vs ${pkg.version} — ` +
            "refusing to flatten two versions into one node_modules folder.",
        );
      }
      continue;
    }
    seen.set(pkg.name, pkg);
    const manifest = JSON.parse(readFileSync(path.join(pkg.dir, "package.json"), "utf8"));
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      queue.push(resolvePackage(dep, pkg.dir));
    }
  }
  return [...seen.values()];
}

function copyFilterFor(pkgName, pkgDir) {
  return (src) => {
    const rel = path.relative(pkgDir, src);
    if (rel === "") {
      return true;
    }
    const parts = rel.split(path.sep);
    // Never nest a package's own node_modules into the flattened tree.
    if (parts[0] === "node_modules") {
      return false;
    }
    if (pkgName === "classic-level") {
      // Runtime needs only the win32-x64 N-API prebuild: drop the LevelDB
      // C++ sources (deps/), the build files, and every other platform's
      // prebuild (android/darwin/linux/win32-ia32).
      if (parts[0] === "deps" || parts[0] === "binding.cc" || parts[0] === "binding.gyp") {
        return false;
      }
      if (parts[0] === "prebuilds" && parts.length > 1 && parts[1] !== "win32-x64") {
        return false;
      }
    }
    return true;
  };
}

function main() {
  const destArg = process.argv[2];
  const dest = destArg ? path.resolve(destArg) : path.join(root, "dist", "node_modules");

  // Safety: this script wipes the destination before copying. Refuse the
  // repo's own node_modules and the filesystem root outright.
  const repoNodeModules = realpathSync(path.join(root, "node_modules"));
  if (dest === repoNodeModules || dest === path.parse(dest).root) {
    fail(`refusing to use ${dest} as the destination node_modules folder.`);
  }

  const closure = runtimeClosure();

  rmSync(dest, { recursive: true, force: true });
  for (const pkg of closure) {
    const target = path.join(dest, pkg.name);
    cpSync(pkg.dir, target, {
      recursive: true,
      dereference: true,
      filter: copyFilterFor(pkg.name, pkg.dir),
    });
    console.log(`package-classic-level: ${pkg.name}@${pkg.version} -> ${target}`);
  }

  const prebuild = path.join(dest, "classic-level", PREBUILD_REL);
  if (!existsSync(prebuild)) {
    fail(
      `expected win32-x64 prebuild at ${prebuild} after copying, but it is missing — ` +
        "the installed classic-level tarball does not contain it; refusing to ship a broken plugin.",
    );
  }
  const sizeKiB = Math.round(statSync(prebuild).size / 1024);
  console.log(
    `package-classic-level: classic-level@${seenVersion(closure)} win32-x64 N-API prebuild (${sizeKiB} KiB) packaged into ${dest}`,
  );
}

function seenVersion(closure) {
  return closure.find((p) => p.name === "classic-level")?.version ?? "?";
}

main();
