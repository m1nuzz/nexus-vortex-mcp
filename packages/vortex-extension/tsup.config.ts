import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["cjs"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // Vortex loads extensions as CommonJS and provides its own copies of
  // heavy runtime deps (electron, react, etc.) — only bundle what's ours.
  // `@nexusmods/vortex-api` is intercepted by Vortex's own require() patch
  // (extensionRequire.ts) at runtime and must never be bundled — the npm
  // package is types-only here, there is no real module to inline.
  noExternal: ["@modelcontextprotocol/server", "@modelcontextprotocol/node", "zod"],
  // classic-level is an optional native dep (offlineState.ts): never bundle
  // its JS/native binding into index.js. Vortex loads only this plugin
  // folder (it never installs deps inside it), so `pnpm run build` runs
  // scripts/package-classic-level.mjs right after tsup to ship the real
  // package — win32-x64 N-API prebuild included — as
  // dist/node_modules/classic-level/** next to the bundle. The dynamic
  // import in offlineState.ts then resolves it at runtime, and still
  // fails soft (offline_unavailable) if it is ever missing/mismatched.
  external: ["electron", "@nexusmods/vortex-api", "classic-level"],
  minify: false,
});
