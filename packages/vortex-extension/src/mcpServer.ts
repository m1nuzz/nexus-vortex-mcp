import http from "node:http";

import { McpServer } from "@modelcontextprotocol/server";
import {
  NodeStreamableHTTPServerTransport,
  localhostHostValidation,
  localhostOriginValidation,
} from "@modelcontextprotocol/node";
import { z } from "zod";

import type { types } from "@nexusmods/vortex-api";
import { log } from "@nexusmods/vortex-api";
import { createBridgeExecutor, handleBridgeRpcRequest } from "./bridgeRpc";
import { writeBridgeFiles } from "./bridgeFile";
import { executeOfflineFromDisk, liveStateFromApi, type OfflineOp } from "./offlineState";
import { actOnUiDialog, listUiDialogs } from "./uiDialogs";
import * as control from "./vortexControl";

type IExtensionApi = types.IExtensionApi;

// Opt-in staleness guard for writes — see assertExpectedContext's own doc comment in
// vortexControl.ts for why this exists (a real cold-run incident: the active profile
// silently reverted mid-analysis with zero signal from any tool here). Shared across
// every write tool that can be meaningfully mis-targeted by a stale assumption about
// what's currently active.
const expectedContextSchema = {
  expectedActiveProfileId: z
    .string()
    .optional()
    .describe(
      "If set, throws instead of proceeding when this isn't the active profile right now " +
        "— guards against the active profile having changed since you last checked it " +
        "(another agent, the user's own Vortex UI, anything). Omit to skip the check.",
    ),
  expectedActiveGameId: z
    .string()
    .optional()
    .describe(
      "If set, throws instead of proceeding when this isn't the active game right now. " +
        "Omit to skip the check.",
    ),
};

const PORT = Number(process.env.VORTEX_MCP_PORT ?? 3701);
const HOST = "127.0.0.1";
// Set VORTEX_MCP_TOKEN to require `Authorization: Bearer <token>` on every request AND to
// unlock the write tools (see startMcpServer) — with no token, only read tools are ever
// registered. Host/Origin checks below are what actually stop DNS-rebinding (a page whose
// hostname resolves to 127.0.0.1); the token is a second, independent gate for writes.
const TOKEN = process.env.VORTEX_MCP_TOKEN;

// Vortex's `confidential` state hive (Nexus API key, OAuth credentials, and anything
// else Vortex core itself treats as a credential — see Application.ts's registerHive
// and store.ts's own exclusion of it from backups) is the one part of the reflected
// state tree that's actually sensitive. Every other selector/path vortex_query can
// reach is harmless mod/profile/game state, so this is a targeted invariant, not a
// return to the curated allowlist this project deliberately removed for writes: it
// names no selectors and no paths, just the one structural hive Vortex core already
// marks as confidential.
const CONFIDENTIAL_REDACTED = "[redacted: state.confidential]";
// A floor on redacted string values, not just object nodes: apiKey-style selectors
// return a freshly computed string with no path a structural check could see, so the
// string itself has to be matched by value too. The floor keeps a short, benign
// string (a username, a locale code) from colliding by coincidence.
const MIN_REDACTED_STRING_LENGTH = 16;

function collectConfidentialProvenance(confidential: unknown): {
  nodes: WeakSet<object>;
  values: Set<string>;
} {
  const nodes = new WeakSet<object>();
  const values = new Set<string>();
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.length >= MIN_REDACTED_STRING_LENGTH) {
        values.add(node);
      }
      return;
    }
    if (node === null || typeof node !== "object") {
      return;
    }
    nodes.add(node);
    for (const child of Object.values(node)) {
      visit(child);
    }
  };
  visit(confidential);
  return { nodes, values };
}

// JSON.stringify(undefined) returns the actual `undefined` value, not a string —
// a legitimate result (an unresolved vortex_query path/selector, found live: an
// MCP response's content[].text must be a string, so an ungated JSON.stringify
// crashed the whole call at the SDK's own response-schema validation instead of
// returning a clean "null"). `?? null` guarantees a real JSON string every time.
//
// Redaction happens here — the one funnel every tool response already passes
// through via JSON.stringify's own tree walk — rather than by gating individual
// selectors/paths before they run. Redacting the input state instead (e.g. handing
// selectors a state whose `confidential` node is replaced first) was considered and
// rejected: it corrupts legitimate selectors that derive a non-secret fact from that
// subtree (an isLoggedIn-shaped check), returning a wrong answer instead of a visible
// redaction. This applies to every read regardless of whether VORTEX_MCP_TOKEN is
// set — a human at Vortex's own UI can't read their stored credential back out as
// plaintext either, so redaction is the UI-parity floor, not a tier a token lifts.
function makeJsonText(api: IExtensionApi): (value: unknown) => { type: "text"; text: string } {
  return (value: unknown) => {
    const { confidential } = api.getState();
    const { nodes, values } = collectConfidentialProvenance(confidential);
    const text = JSON.stringify(
      value ?? null,
      (_key, val: unknown) => {
        if (typeof val === "object" && val !== null && nodes.has(val)) {
          return CONFIDENTIAL_REDACTED;
        }
        if (typeof val === "string" && values.has(val)) {
          return CONFIDENTIAL_REDACTED;
        }
        return val;
      },
      2,
    );
    return { type: "text", text };
  };
}

function registerReadTools(server: McpServer, api: IExtensionApi): void {
  registerDiscoveryTools(server, api);
  registerModInventoryTools(server, api);
  registerDownloadAndRuleTools(server, api);
  registerDiagnosticTools(server, api);
  registerDialogTools(server, api);
  registerOfflineTools(server, api);
}

// Offline state.v2 reads (adapted from bimoalfarrabi/vortex-nexus-mcp,
// MIT — see offlineState.ts attribution). Read-only and always registered:
// they snapshot-copy the LevelDB and never open the live DB dir, so they
// work with Vortex closed and need no write token beyond the request gate.
// While Vortex is running it holds the LevelDB MANIFEST/WAL locked on
// Windows and the snapshot copy fails EBUSY — the tools then fall back to
// the live Vortex API state (see executeOfflineFromDisk) and say so in the
// result's `source` field. The fallback is read-only state access, never a
// write path.
function registerOfflineTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  const offlineGame = {
    gameId: z
      .string()
      .min(1)
      .max(200)
      .describe("Vortex game slug, e.g. cyberpunk2077 (see vortex_offline_games)."),
  };
  const register = (name: OfflineOp, description: string, inputSchema: z.ZodRawShape): void => {
    server.registerTool(
      name,
      {
        description:
          description +
          " Falls back to live Vortex API state when the LevelDB snapshot is locked " +
          "(Vortex running) — the result's `source` field says which path served it.",
        inputSchema: z.object(inputSchema),
      },
      async (input: Record<string, unknown>) => ({
        content: [
          jsonText(
            await executeOfflineFromDisk(name, input, {
              getLiveState: () => liveStateFromApi(api),
            }),
          ),
        ],
      }),
    );
  };
  register(
    "vortex_offline_games",
    "OFFLINE (no Vortex needed): list games that have mods recorded in Vortex state.v2, with mod counts. Reads a snapshot copy of the LevelDB; state may be up to ~1 minute stale.",
    {},
  );
  register(
    "vortex_offline_profiles",
    "OFFLINE: list Vortex profiles (optionally for one game) and mark the active profile per game. Profile enable state lives in the DB, not on disk folders.",
    { gameId: z.string().min(1).max(200).optional() },
  );
  register(
    "vortex_offline_mods",
    "OFFLINE: list mods for a game with enabled state for a profile (defaults to the active profile), Nexus id, version, category name, author. Absence from a profile modState means not enabled there. Paginated.",
    {
      ...offlineGame,
      profileId: z.string().min(1).max(200).optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(50),
    },
  );
  register(
    "vortex_offline_load_order",
    "OFFLINE: current load order for a profile. Returns plugin order when present, otherwise file-based (archive/redmod) orders Vortex stores per deployer, annotated with kind.",
    {
      ...offlineGame,
      profileId: z.string().min(1).max(200).optional(),
      deployer: z.string().min(1).max(200).optional(),
    },
  );
  register(
    "vortex_offline_conflicts",
    "OFFLINE: enabled dependency/variant mods most likely to need a conflict check, plus current load-order names. Vortex stores no resolved conflict graph, so true resolution still needs live Vortex or the Nexus API.",
    { ...offlineGame, profileId: z.string().min(1).max(200).optional() },
  );
  register(
    "vortex_offline_duplicates",
    "OFFLINE: mods installed more than once (same Nexus mod id, multiple installs) or same display name duplicates.",
    { ...offlineGame },
  );
  register(
    "vortex_offline_stale",
    "OFFLINE: mods where the DB knows a newer Nexus version/file than the installed one (attributes.newestVersion/newestFileId vs installed). Heuristic: compare semantically, may have false positives for un-refreshed mods.",
    { ...offlineGame },
  );
  register(
    "vortex_offline_history",
    "OFFLINE: recent mod enable/disable actions recorded in Vortex history (undo stack).",
    { limit: z.number().int().min(1).max(200).default(50) },
  );
  register(
    "vortex_offline_info",
    "OFFLINE: game install paths, store, staging dir, game version, deploy state, plus the signed-in Nexus account summary stored in the DB.",
    { ...offlineGame },
  );
}

// Split from one large registerReadTools by domain — vortex_describe/scan_extension_actions/
// vortex_query all discover *what's callable* rather than reading specific game state.
function registerDiscoveryTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "vortex_describe",
    {
      description:
        "Discover the live Vortex API surface: callable selector names (for vortex_query, " +
        "with known caveats in `selectorHints`, e.g. selectorHints.knownGames warns it's a " +
        "5000-entry catalog that blows the response limit and points at 'discovered' " +
        "instead), every action/api.ext function/event/api method name dispatchable via " +
        "vortex_dispatch (`actions`/`extensionApis`/`eventNames`/`apiMethods` — all of these " +
        "are callable, no allowlist; the loopback bind + bearer token is the real security " +
        "boundary), with real positional argument order for the ones this project has " +
        "verified (`dispatchHints`/`extensionApiHints`/`eventHints`/`listenerHints`, e.g. " +
        'dispatchHints.setModEnabled = "profileId: string, modId: string, enable: boolean" ' +
        "— missing from these maps just means no pre-verified arg order/caveat, not that " +
        'it\'s unavailable; eventHints/listenerHints also document the "__CALLBACK__" ' +
        "sentinel position for the few events/apiMethods that need one — a listenerHints " +
        "entry means that apiMethod registers a persistent listener instead of performing a " +
        "one-off action; see poll_listener), and top-level Redux state keys (for " +
        "vortex_query's path mode, includes state added by any loaded extension, not just " +
        "core Vortex). Reflects whatever Vortex is actually running right now — new " +
        "selectors/actions/events/state show up here without an extension rebuild.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.describeApi(api))],
    }),
  );

  server.registerTool(
    "scan_extension_actions",
    {
      description:
        "Discover real dispatchable Redux action type strings — and, where recoverable, " +
        "their payload shape — by scanning every installed extension's own compiled JS " +
        "on disk (bundled + user-installed, both plain files, no source checkout or " +
        "app.asar archive parsing needed). This is what most action creators defined " +
        "inside an extension's own module (as opposed to Vortex core) actually need: " +
        "vortex_describe's `actions` list only contains what's re-exported through the " +
        "published @nexusmods/vortex-api package, which most extension-internal action " +
        "creators (confirmed live: 79 of 81 across this install's extensions) never are " +
        "— those are otherwise undiscoverable, not just undocumented. Each result's " +
        "`type` is usable directly with vortex_dispatch as action='type:<type>'. " +
        "`payloadKeys` maps each payload object key to which positional argument (0-" +
        "indexed) it came from in the original creator — e.g. {pluginName: 0, enabled: " +
        "1} means dispatch with args=[{pluginName: <value>, enabled: <value>}]. " +
        "`passthroughPayload: true` means the payload IS the single argument directly — " +
        "dispatch with args=[<value>] (no wrapping object). `noPayload: true` means the " +
        "action creator takes no argument at all — dispatch with args=[] (this is a " +
        "CONFIRMED shape, not an unknown one). When payloadKeys is empty and both flags " +
        "are false, the type string was recovered but its shape wasn't recognized — " +
        "still more than nothing, but verify the shape yourself before dispatching. " +
        "IMPORTANT LIMIT: this recovers dispatch SHAPE, not reducer BEHAVIOR — the " +
        "creator's argument shape and what the reducer actually does with it are two " +
        "separate pieces of code, only the first is scanned. Confirmed live: gamebryo-" +
        "plugin-management's TOGGLE_TUTORIAL (shape {tutorialId: 0, isOpen: 1}) silently " +
        "ignores the isOpen value and forces true whenever tutorialId differs from the " +
        "currently-open one — dispatching a 'correct-shaped' payload does not guarantee " +
        "the effect its field names imply. Read state before AND after your first real " +
        "dispatch of any newly-discovered action to confirm what it actually does, don't " +
        "trust the shape alone. One reassuring counterpoint, also confirmed live: " +
        "gamebryo-plugin-management's userlist-related actions (setGroup/addRule/" +
        "removeRule/addGroup/removeGroup/addGroupRule/removeGroupRule) all match plugin " +
        "names case-INsensitively when updating an existing entry — exact casing of a " +
        "pluginId/pluginName argument doesn't matter for those, confirmed by dispatching " +
        "a deliberately-wrong-case pluginId live and observing it correctly update the " +
        "existing entry with no duplicate created — but this is specific to that " +
        "extension's userlist reducers, not a guarantee for every action found here. " +
        "Cached after the first call " +
        "(these files only change when Vortex/an extension updates) — pass forceRefresh " +
        "to re-scan after an update. A real filesystem scan across every installed " +
        "extension, not instant, but a one-time cost per process lifetime.",
      inputSchema: z.object({
        forceRefresh: z
          .boolean()
          .optional()
          .describe("Re-scan instead of returning the cached result from an earlier call"),
      }),
    },
    async ({ forceRefresh }) => ({
      content: [jsonText(await control.scanExtensionActions(api, forceRefresh))],
    }),
  );

  server.registerTool(
    "vortex_query",
    {
      description:
        "Read Vortex state. Two modes: `selector` calls that named vortex-api selector as " +
        "`(state, ...args)` (e.g. selector='activeProfileId', or selector='profiles' then " +
        "cross-reference the id yourself); `path` walks the Redux state tree by key " +
        "(e.g. path=['persistent','mods','skyrimse']). Use vortex_describe first to see what's " +
        "available. Genuinely read-only (can't mutate anything) — for calling an api.ext " +
        "function (which can have side effects), use vortex_dispatch instead. Anything sourced " +
        "from state.confidential (the stored Nexus API key/OAuth credential) comes back as " +
        '"[redacted: state.confidential]" — this is unconditional, not something the write ' +
        "token lifts; a selector that only derives a non-secret fact from that subtree (e.g. " +
        "isLoggedIn) is unaffected.",
      inputSchema: z.object({
        selector: z.string().optional(),
        args: z.array(z.unknown()).optional(),
        path: z.array(z.string()).optional(),
      }),
    },
    async ({ selector, args, path }) => {
      if (selector !== undefined) {
        return { content: [jsonText(control.querySelector(api, selector, args))] };
      }
      if (path !== undefined) {
        return { content: [jsonText(control.queryStatePath(api, path))] };
      }
      throw new Error("Provide either `selector` or `path`.");
    },
  );
}

// Mod/plugin/profile inventory reads.
function registerModInventoryTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "list_profiles",
    {
      description:
        "List Vortex profiles (defaults to every game; pass gameId to filter to one), with " +
        "name, active status, and mod counts — a formatted join vortex_query can't do in one " +
        "call: the raw path (persistent.profiles) dumps every profile's full per-mod enabled " +
        "state, which can run past 500K characters and blow the response limit on a large " +
        "modlist (found live). Sorted most-recently-activated first.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Filter to profiles for this game id"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(control.listProfiles(api, gameId))],
    }),
  );

  server.registerTool(
    "list_mods",
    {
      description:
        "List mods for a game (defaults to the active game), with friendly names and enabled " +
        "state for the active profile — a formatted join vortex_query can't do in one call. " +
        "A large modlist (hundreds of mods) can exceed the client's response size limit; use " +
        "enabledOnly/nameFilter/limit to narrow the result rather than requesting everything.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        enabledOnly: z.boolean().optional().describe("Only include currently-enabled mods"),
        nameFilter: z.string().optional().describe("Case-insensitive substring match on mod name"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap the number of results returned"),
      }),
    },
    async ({ gameId, enabledOnly, nameFilter, limit }) => ({
      content: [jsonText(control.listMods(api, gameId, { enabledOnly, nameFilter, limit }))],
    }),
  );

  server.registerTool(
    "list_load_order",
    {
      description:
        "List the current Gamebryo/LOOT plugin load order (.esp/.esm/.esl), sorted by index. " +
        "Only available for games using plugin-based load ordering (e.g. Skyrim, Fallout) — " +
        "throws for games that don't have one active. `isNative` marks plugins the game " +
        "engine loads by itself (base game, DLC, Creation Club); those are always reported " +
        "enabled, whatever Vortex's stored flag says.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.listLoadOrder(api))],
    }),
  );

  server.registerTool(
    "get_plugin_details",
    {
      description:
        "Get the same rich per-plugin info Vortex's own Plugins tab shows — master " +
        "list, LOOT messages/warnings, dirty-edit status (ITM/UDR), group, version — by " +
        "triggering the SAME real LOOT lookup the UI panel and the LOOT-sort mechanism " +
        "both use, merged with load order (index/enabled) and the base record Vortex " +
        "already caches (modId, deployed, isNative). list_load_order alone only gives " +
        "you index/enabled — this is the rest of what the tab surfaces. Only supports " +
        "the active game (load order and plugin state have no per-game storage for an " +
        "inactive game). A real, potentially slow LOOT call — capped at 25 plugins and " +
        "30s per call, pass a subset and make repeat calls for a full modlist. " +
        "`messages` is opaque (from the `loot` native package, not vendored here) — read " +
        "fields as found rather than assuming a schema.",
      inputSchema: z.object({
        pluginNames: z
          .array(z.string())
          .min(1)
          .max(25)
          .describe("Plugin file names to fetch details for; max 25 per call"),
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ pluginNames, gameId }) => ({
      content: [jsonText(await control.getPluginDetails(api, pluginNames, gameId))],
    }),
  );

  server.registerTool(
    "list_categories",
    {
      description:
        "List a game's mod categories (defaults to the active game), sorted by display order, " +
        "with a mod count per category — a join vortex_query can't do in one call.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(control.listCategories(api, gameId))],
    }),
  );
}

// Downloads and mod-rule/conflict-linkage reads.
function registerDownloadAndRuleTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "list_downloads",
    {
      description:
        "List the download queue/history for a game (defaults to the active game): name, " +
        "state, progress percent, size, start time, installedModId — a formatted view raw " +
        "vortex_query selectors (downloadsForGame/activeDownloads) don't give you in one " +
        "call. Defaults to every state except 'finished' (found live: a real download " +
        "history can run hundreds of entries deep and blow the response size limit if you " +
        "dump it all — what's usually wanted is what's active/stuck/failed, not the " +
        "archive). Pass states=['finished'] (optionally alongside others) to include " +
        "completed downloads; use limit to cap results, most-recently-started first. To " +
        "check whether a specific download is currently installed as a mod, use " +
        "installedModId (matches list_mods'/find_mod_by_file's id) rather than matching by " +
        "name — Nexus display names and installed-mod names commonly diverge. Note: " +
        "installedModId can be stale for a superseded download of a mod that's since been " +
        "updated in place under the same modId.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        states: z
          .array(z.string())
          .optional()
          .describe(
            "Only these download states (init/started/paused/finalizing/finished/failed/" +
              "redirect); omit for every state except 'finished'",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap the number of results, most-recently-started first"),
      }),
    },
    async ({ gameId, states, limit }) => ({
      content: [jsonText(control.listDownloads(api, gameId, { states, limit }))],
    }),
  );

  server.registerTool(
    "find_stale_downloads",
    {
      description:
        "Group downloads that came from the SAME Nexus mod page (not the same field " +
        "list_downloads' installedModId reads — this groups by the Nexus page id nested " +
        "in each download's own metadata) and report every group with more than one " +
        "entry: multiple archives ever downloaded for one mod, typically old versions " +
        "left behind after updating. Each entry's `installed` flags whether THAT " +
        "download's content is currently deployed — confirmed live that MORE THAN ONE " +
        "entry in a group can show true simultaneously (Vortex updates a mod in place " +
        "under the same modId, so an older download can keep a stale-but-live-looking " +
        "installed pointer even though a newer one is what's actually deployed), so " +
        "don't assume exactly one true value. Every entry showing installed:false is a " +
        "real candidate for manual deletion to reclaim disk space. Reports raw facts " +
        "only, no verdict; you may have a real reason to keep an old version.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(control.findStaleDownloads(api, gameId))],
    }),
  );

  server.registerTool(
    "list_notifications",
    {
      description:
        "List Vortex's current notifications (errors, warnings, info) — what Vortex itself " +
        "is currently flagging as a problem, useful for diagnosing 'mod is enabled but " +
        "doesn't work'-class issues.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.listNotifications(api))],
    }),
  );

  server.registerTool(
    "list_mod_rules",
    {
      description:
        "List a mod's dependency/conflict rules (before/after/requires/conflicts/...), " +
        "resolving each reference to the target mod's friendly name when it's installed — " +
        "a join vortex_query can't do in one call.",
      inputSchema: z.object({
        modId: z
          .string()
          .min(1, "modId is required (query list_mods to find one)")
          .describe("Mod id (query list_mods to find one)"),
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ modId, gameId }) => ({
      content: [jsonText(control.listModRules(api, modId, gameId))],
    }),
  );

  server.registerTool(
    "find_mod_dependents",
    {
      description:
        "Find every OTHER installed mod whose own rules reference this one — the reverse " +
        "of list_mod_rules, which only shows rules recorded ON the mod you ask about. " +
        "Answers 'what depends on/conflicts with/orders around this mod', e.g. before " +
        "removing or updating it. A join vortex_query/list_mod_rules can't do in one call " +
        "without scanning every other installed mod yourself.",
      inputSchema: z.object({
        modId: z
          .string()
          .min(1, "modId is required (query list_mods to find one)")
          .describe("Mod id (query list_mods to find one)"),
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ modId, gameId }) => ({
      content: [jsonText(control.findModDependents(api, modId, gameId))],
    }),
  );

  server.registerTool(
    "find_mod_by_file",
    {
      description:
        "Find which installed mod(s) contain a file with this name, by scanning mod " +
        "staging folders on disk (no reflectable API exposes this). Scans only enabled " +
        "mods by default — fast; pass includeDisabled to search every installed mod " +
        "instead (much slower for a large modlist, but useful for an orphaned/leftover " +
        "file whose owning mod isn't currently enabled).",
      inputSchema: z.object({
        filename: z.string().describe("Bare file name to search for, e.g. 'texture.dds'"),
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        includeDisabled: z
          .boolean()
          .optional()
          .describe("Search every installed mod, not just enabled ones (slower)"),
      }),
    },
    async ({ filename, gameId, includeDisabled }) => ({
      content: [jsonText(await control.findModByFile(api, filename, { gameId, includeDisabled }))],
    }),
  );

  server.registerTool(
    "list_file_conflicts",
    {
      description:
        "List files provided by more than one currently-enabled mod (for the active/given " +
        "profile) — the read side of conflict resolution; found by scanning mod staging " +
        "folders on disk, no reflectable API exposes this. Each entry's `risk` is a coarse " +
        "file-type hint (high: plugins/scripts/archives, medium: interface/config, low: " +
        "everything else, e.g. meshes/textures) — not a winner. Doesn't report a winner — " +
        "Vortex's actual resolution depends on deploy/rule order in ways not safe to " +
        "reimplement here. Resolve a conflict via vortex_dispatch: setFileOverride to pick " +
        "a winning mod for specific files, or addModRule with type 'before'/'after' to " +
        "control deploy order between two mods.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        nameFilter: z
          .string()
          .optional()
          .describe("Case-insensitive substring match on the conflicting file's path"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap the number of results returned"),
      }),
    },
    async ({ gameId, nameFilter, limit }) => ({
      content: [jsonText(await control.listFileConflicts(api, { gameId, nameFilter, limit }))],
    }),
  );
}

// Health/diagnostic reads — missing masters, runtime errors, duplicate/stale/conflicting
// mods, orphaned files, Nexus update checks.
function registerDiagnosticTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "find_missing_masters",
    {
      description:
        "Find enabled plugins whose master files aren't themselves enabled — reads each " +
        "plugin's real TES4 header from the game's Data folder (the Bethesda plugin " +
        "format's own binary spec, not Vortex-specific), since Vortex doesn't expose a " +
        "resolved-masters selector. A very common real troubleshooting need (a patch " +
        "enabled without its base mod).",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(await control.findMissingMasters(api, gameId))],
    }),
  );

  server.registerTool(
    "list_runtime_errors",
    {
      description:
        "Read recent Papyrus error lines and crash log excerpts from the game's real " +
        "save-data folder (Documents/My Games/<game>) — Vortex has no concept of game " +
        "runtime logs, this is pure filesystem reading. Doesn't try to parse or explain " +
        "crash log internals (format varies by crash-logging mod) — surfaces the raw " +
        "excerpt for you to reason about. Each entry's `mentionedFiles` lists any .esp/" +
        ".esm/.esl/.dll/.pex filenames spotted in the text — pass one to find_mod_by_file " +
        "to resolve which mod it belongs to. Only supports games with a verified save-data " +
        "folder name (currently skyrimse, skyrimvr) — throws clearly for anything else.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        maxCrashLogs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap how many recent crash logs to include (default 3)"),
      }),
    },
    async ({ gameId, maxCrashLogs }) => ({
      content: [jsonText(await control.listRuntimeErrors(api, { gameId, maxCrashLogs }))],
    }),
  );

  server.registerTool(
    "list_duplicate_mods",
    {
      description:
        "Find installed mods that look like duplicates or redundant leftovers — never " +
        "auto-resolved, purely informational (same 'report candidates, don't decide' " +
        "stance as list_file_conflicts). Two checks: more than one installed mod sharing " +
        "the same Nexus mod id (metadata-only, cheap), and mods whose entire file set is " +
        "contained in another mod's (usually an old/redundant version left installed). " +
        "Scans only enabled mods by default — fast; includeDisabled searches every " +
        "installed mod instead (much slower for a large modlist).",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        includeDisabled: z
          .boolean()
          .optional()
          .describe("Search every installed mod, not just enabled ones (slower)"),
      }),
    },
    async ({ gameId, includeDisabled }) => ({
      content: [jsonText(await control.listDuplicateMods(api, { gameId, includeDisabled }))],
    }),
  );

  server.registerTool(
    "find_stale_mods",
    {
      description:
        "List DISABLED mods for a profile (defaults to the active one), sorted oldest-" +
        "disabled first — candidates for actually removing rather than leaving disabled " +
        "forever. `disabledSince` is when the mod's enabled state was last toggled " +
        "(despite Vortex's own field name for it, enabledTime, this is set even for " +
        "currently-disabled mods and tracks the last flip either direction) — how long " +
        "ago that was is the real 'how stale' signal, not the enabled flag alone. " +
        "Reports raw facts only, no verdict: a mod can be deliberately kept disabled as " +
        "an alternate (e.g. two versions of a texture pack for different playthroughs).",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        profileId: z.string().optional().describe("Profile id; defaults to the active profile"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap the number of results, oldest-disabled first"),
      }),
    },
    async ({ gameId, profileId, limit }) => ({
      content: [jsonText(control.findStaleMods(api, { gameId, profileId, limit }))],
    }),
  );

  server.registerTool(
    "list_known_mod_conflicts",
    {
      description:
        "Surfaces real 'conflicts'-type rules Vortex already has recorded on enabled mods " +
        "(mod.rules — the same field list_mod_rules reads, often populated from Nexus mod " +
        "page metadata or added by the user). Genuine Vortex data, not invented " +
        "compatibility knowledge — `targetEnabled` tells you whether the conflicting mod " +
        "is actually active right now.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(control.listKnownModConflicts(api, gameId))],
    }),
  );

  server.registerTool(
    "list_unsolved_conflicts",
    {
      description:
        "List file conflicts between enabled mods that have NO rule resolving them yet — " +
        "the read side of Vortex's own conflict-resolution ('Set Rule') workflow, which " +
        "list_file_conflicts deliberately declines to editorialize on. Each entry " +
        "includes Vortex's OWN suggestion (before/after/null), the same recommendation " +
        "its in-app conflict dialog offers as 'Use Suggested' — real computed data from " +
        "the built-in mod-dependency-manager extension, not invented. To apply a " +
        "non-null suggestion: vortex_dispatch action='addModRule' args=[gameId, modId, " +
        "{type: suggestion, reference: {id: otherModId}}] — modId/otherModId come from " +
        "THIS entry, and the direction matters (get modId/otherModId backwards and " +
        "you'll order the mods the wrong way). A null suggestion means Vortex has no " +
        "confident answer and a human has to pick. Always scoped to the ACTIVE game — " +
        "no gameId param, this data doesn't exist per-game the way most state here does.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.listUnsolvedConflicts(api))],
    }),
  );

  server.registerTool(
    "find_missing_deployed_files",
    {
      description:
        "Find plugins where Vortex's load-order state, what's actually deployed to the " +
        "game's Data folder, and what the game's own plugins.txt says is active all " +
        "disagree — reads both real files directly rather than trusting Vortex's " +
        "in-memory state alone, since a deploy can silently partially fail. " +
        "`activeInPluginsTxt` is `null` when the plugin isn't listed there at all — " +
        "normal for game/DLC masters, which the engine activates implicitly without an " +
        "entry, so that's never itself a discrepancy. No verdict about which source is " +
        "'right'. Only supports games with a verified save-data folder name (currently " +
        "skyrimse, skyrimvr).",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(await control.findMissingDeployedFiles(api, gameId))],
    }),
  );

  server.registerTool(
    "find_orphaned_files",
    {
      description:
        "Find files Vortex's own deployment manifest (<Data>/vortex.deployment.json — " +
        "the same bookkeeping Vortex reads for its own Purge) still attributes to a mod " +
        "that no longer has a matching entry in the current mod list, but that are still " +
        "physically present in the Data folder — the read side of a commonly-reported " +
        "Vortex complaint (uninstalling a mod sometimes leaves its .esp/texture files " +
        "behind). `source` is NOT a mod id — it's the owning mod's installationPath " +
        "(staging folder name), which can diverge from a mod's `id` across updates; " +
        "don't try to match it against list_mods' id directly. An empty result means " +
        "either genuinely nothing orphaned, or the game has never been deployed (no " +
        "manifest yet) — this tool can't distinguish those. Only covers the default mod " +
        "type's manifest.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
      }),
    },
    async ({ gameId }) => ({
      content: [jsonText(await control.findOrphanedFiles(api, gameId))],
    }),
  );

  server.registerTool(
    "check_nexus_mod_updates",
    {
      description:
        "Check installed Nexus-sourced mods for available updates via Vortex's own " +
        "built-in integration and the user's existing Vortex login — no separate API " +
        "key. Kept as a dedicated tool (unlike get-mod-info, now folded into " +
        "vortex_query's extApi mode) because it does a real join vortex_query can't do " +
        "in one call: resolving mod ids to full IMod records and filtering to Nexus-" +
        "sourced ones before calling the underlying api.ext function. Makes one real, " +
        "rate-limited network call per mod through Vortex's own nexusCheckModsVersion — " +
        "confirmed live to exceed a 300s MCP call timeout well before covering even a " +
        "modest (~50 mod) list, so every call caps itself at `limit` (25) mods rather " +
        "than trying everything and timing out with no partial results — this applies " +
        "even when you pass modIds explicitly, since the timeout risk is the same either " +
        "way. Check the result's eligibleCount vs checkedCount: if eligibleCount is " +
        "higher, there's more to check — pass the remaining mod ids explicitly in a " +
        "follow-up call to cover the rest in batches. Consumes the user's real Nexus API " +
        "request quota — don't call this in a loop.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        modIds: z
          .array(z.string())
          .optional()
          .describe(
            "Vortex mod ids to check; defaults to the first `limit` installed Nexus-" +
              "sourced mods. `limit` still applies when you pass this explicitly.",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap on how many mods to check per call; default 25"),
      }),
    },
    async ({ gameId, modIds, limit }) => ({
      content: [jsonText(await control.checkNexusModUpdates(api, gameId, modIds, limit))],
    }),
  );
}

// Vortex's own dialog/external-change UI state.
function registerDialogTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "list_dialogs",
    {
      description:
        "List Vortex's currently-open GENERIC modal dialogs (showDialog-based — most " +
        "confirmation/question/error prompts) — distinct from list_notifications' toast " +
        "notifications. Each entry's `actions` array is the exact set of labels " +
        "closeDialog's actionKey must match (via vortex_dispatch) — read this before " +
        "responding, never guess a choice. Does NOT cover the 'files changed outside " +
        "Vortex' dialog that can block a deploy/purge/profile-switch — confirmed live " +
        "that one uses a separate mechanism entirely and stays invisible here even while " +
        "genuinely open and stalling a deploy; use list_external_changes for that one.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.listDialogs(api))],
    }),
  );

  server.registerTool(
    "list_external_changes",
    {
      description:
        "List pending 'external changes' Vortex detected (a deployed file differs from " +
        "what Vortex itself put there) that are BLOCKING an in-progress deploy/purge/" +
        "profile-switch — confirmed live to be invisible to list_dialogs and to " +
        "list_notifications (which only shows a generic stalled 'Deploying' activity, no " +
        "hint it's actually stuck waiting on a decision). If a deploy/switch_profile call " +
        "seems to hang, check this. Each entry's `action` is Vortex's own already-chosen " +
        "default (e.g. 'newest'). Answer the dialog itself with list_ui_dialogs + " +
        "act_on_ui_dialog.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(control.listExternalChanges(api))],
    }),
  );

  server.registerTool(
    "list_ui_dialogs",
    {
      description:
        "List every modal dialog Vortex's UI is showing right now, read from the screen " +
        "itself rather than from state, so it covers all of them: showDialog prompts, the " +
        "External Changes dialog, installers, extension dialogs. Each has its title, body " +
        "text, and controls (buttons, links, checkboxes, radios, selects, text fields) " +
        "with their current values; a control's `ref` is what act_on_ui_dialog takes. " +
        "Dialogs are listed oldest first; the last one is on top. Empty when Vortex's " +
        "window isn't rendering (e.g. still starting).",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [jsonText(listUiDialogs())],
    }),
  );
}

function registerWriteTools(server: McpServer, api: IExtensionApi): void {
  const jsonText = makeJsonText(api);
  server.registerTool(
    "switch_profile",
    {
      description:
        "Switch Vortex to a different profile by id (query list_profiles to find one). NOT " +
        "instant or lightweight: read from Vortex's own profile_management source, this " +
        "purges the current profile's deployed files then deploys the new profile's mods — " +
        "real, potentially slow filesystem work, the same as switching profiles in the " +
        "Vortex UI. This tool call returns as soon as the switch is DISPATCHED, not once " +
        "deployment finishes — poll needToDeployForGame or watch for a 'deploying' " +
        "notification (list_notifications) if you need to know when it's actually done. " +
        "Switching to an unknown profileId throws. Pass expectedActiveProfileId to guard " +
        "against acting on a stale assumption about what's currently active — see its own " +
        "param description.",
      inputSchema: z.object({
        profileId: z.string().describe("Target profile id (query list_profiles to find one)"),
        expectedActiveProfileId: expectedContextSchema.expectedActiveProfileId,
      }),
    },
    async ({ profileId, expectedActiveProfileId }) => {
      control.switchProfile(api, profileId, { activeProfileId: expectedActiveProfileId });
      return { content: [{ type: "text", text: `Switched to profile ${profileId}` }] };
    },
  );

  server.registerTool(
    "clone_profile",
    {
      description:
        "Clone an existing profile into a new one (copies its on-disk profile directory " +
        "— load order, ini tweaks — plus its mod enabled-state), the same operation as " +
        "Vortex's own 'Clone' button. Only ever reads the source profile; never modifies it " +
        "or switches the active profile. The clone is always for the SAME game as the " +
        "source — there's no gameId param and no cross-game cloning. Returns the new " +
        "profile in the same summary shape list_profiles entries have (id, name, gameId, " +
        "active, modCount, enabledModCount, lastActivated).",
      inputSchema: z.object({
        sourceProfileId: z
          .string()
          .describe("Profile id to clone (query list_profiles to find one)"),
        name: z
          .string()
          .optional()
          .describe("Name for the new profile; defaults to '<source> (clone)'"),
      }),
    },
    async ({ sourceProfileId, name }) => {
      const cloned = await control.cloneProfile(api, sourceProfileId, name);
      return { content: [jsonText(cloned)] };
    },
  );

  server.registerTool(
    "vortex_dispatch",
    {
      description:
        "Dispatch a named Vortex action creator, api.ext function, event, or direct api " +
        "method — tried in that order. (1) Redux action creator (e.g. action='setModEnabled') " +
        "— NOT runtime-validated: found live that a wrong argument type (a string where a " +
        "boolean was expected) or a missing required argument both dispatch successfully with " +
        "no error, silently carrying the bad payload into the reducer/UI rather than " +
        "rejecting it here — double-check argument order/types yourself, especially for " +
        "anything missing from dispatchHints. (2) api.ext function (e.g. " +
        "action='nexusGetModInfo') — unlike action creators, these DO throw on a wrong " +
        "argument shape, but as a raw, unhelpful runtime error (e.g. a bare " +
        '"x.trim is not a function" with no indication which argument or what shape was ' +
        "expected) rather than a validation message — see extensionApiHints for the " +
        "verified subset, and expect to iterate by trial and error on anything else. " +
        "(3) a currently-registered " +
        "event name, emitted via api.events.emit — most fire-and-forget by default; pass " +
        '"__CALLBACK__" as one of the args at the position Vortex\'s own handler expects a ' +
        "Node-style (err, result?) => void callback and vortex_dispatch will await real " +
        "completion instead (e.g. action='deploy-mods', args=['__CALLBACK__'] resolves once " +
        "deployment actually finishes, not just once it started). A null arg is passed as " +
        "a skipped optional one (JSON can't skip). Waits give up after 120 s, or return " +
        "blocked: 'dialog' as soon as a dialog opens (see act_on_ui_dialog); async " +
        "api.ext/api methods get the same 120 s limit. (4) a direct method on the " +
        "api object itself (e.g. action='sendNotification') — a small subset of these " +
        "(onStateChange, onAsync, registerProtocol, registerRepositoryLookup; see " +
        "vortex_describe's `listenerHints`) register a persistent listener instead of " +
        'performing a one-off action: pass "__CALLBACK__" the same way, and this returns a ' +
        "listenerId immediately rather than waiting for anything — poll what it's captured " +
        "with poll_listener. (5) action='type:SOME_TYPE' (note the literal 'type:' prefix) " +
        "dispatches a raw {type, payload} Redux action directly, args[0] being the WHOLE " +
        "payload — an escape hatch for actions defined inside a game extension's own " +
        "module (e.g. gamebryo-plugin-management's per-plugin enable toggle) that aren't " +
        "re-exported through @nexusmods/vortex-api and so don't appear anywhere in path " +
        "(1)'s `actions` list at all — see dispatchHints for 'type:'-prefixed entries " +
        "this project has verified. Deliberately requires the explicit prefix rather than " +
        "silently falling back to a raw dispatch for any unrecognized name, since most " +
        "reducers ignore an unknown type — a typo would otherwise silently no-op instead " +
        "of throwing a clear error. Not allowlisted: everything in vortex_describe's `actions`/" +
        "`extensionApis`/`eventNames`/`apiMethods` lists is callable this way once you hold " +
        "the write-tier token — that token, not a curated list, is the actual security " +
        "boundary, matching what a human at Vortex's own UI can already do. Use " +
        "vortex_describe's `dispatchHints`/`extensionApiHints`/`eventHints`/`listenerHints` " +
        "for the real argument order (incl. the __CALLBACK__ position) where this project has " +
        "verified one; for anything else, check Vortex's source or test carefully with a " +
        "state read before/after. Pass expectedActiveProfileId/expectedActiveGameId to guard " +
        "against dispatching a write based on a stale assumption about what's currently " +
        "active — see their own param descriptions.",
      inputSchema: z.object({
        action: z.string().describe("Action creator, api.ext function, event, or api method name"),
        args: z
          .array(z.unknown())
          .optional()
          .describe(
            "Positional arguments for the action creator/function/event/method " +
              '(include "__CALLBACK__" at the callback position to await a callback-based ' +
              "event, or to register a persistent listener)",
          ),
        expectedActiveProfileId: expectedContextSchema.expectedActiveProfileId,
        expectedActiveGameId: expectedContextSchema.expectedActiveGameId,
      }),
    },
    async ({ action, args, expectedActiveProfileId, expectedActiveGameId }) => {
      const dispatched = await control.dispatchAction(api, action, args, {
        activeProfileId: expectedActiveProfileId,
        activeGameId: expectedActiveGameId,
      });
      return { content: [jsonText(dispatched)] };
    },
  );

  server.registerTool(
    "act_on_ui_dialog",
    {
      description:
        "Answer a dialog list_ui_dialogs shows, the way a user would: click its buttons " +
        "and links, tick checkboxes and radios, pick select options, type into text " +
        "fields — in the given order. Works for any Vortex dialog, including ones Vortex " +
        "keeps no reachable state for (e.g. External Changes: click its 'all' links or " +
        "rows' choices, then Confirm). Give each step's `label` from list_ui_dialogs so a " +
        "dialog that changed in between fails instead of getting the wrong click. Returns " +
        "the dialogs open afterwards (a click can close this one or open another). An " +
        "operation the dialog was blocking carries on by itself; it doesn't report back here.",
      inputSchema: z.object({
        dialogRef: z.number().int().min(0).describe("The dialog's ref from list_ui_dialogs"),
        expectedTitle: z
          .string()
          .optional()
          .describe("Fail unless the dialog still has this title"),
        steps: z
          .array(
            z.union([
              z.object({
                ref: z.number().int().min(0),
                label: z.string().optional(),
                click: z.literal(true),
              }),
              z.object({
                ref: z.number().int().min(0),
                label: z.string().optional(),
                value: z
                  .union([z.string(), z.boolean()])
                  .describe("true/false for a checkbox or radio; a string otherwise"),
              }),
            ]),
          )
          .min(1)
          .describe("Controls to act on, by their ref from list_ui_dialogs"),
      }),
    },
    async ({ dialogRef, steps, expectedTitle }) => ({
      content: [jsonText(await actOnUiDialog(dialogRef, steps, expectedTitle))],
    }),
  );

  server.registerTool(
    "poll_listener",
    {
      description:
        "Read back what a persistent listener registered via vortex_dispatch (onStateChange/" +
        "onAsync/registerProtocol/registerRepositoryLookup) has captured. Non-destructive — " +
        "repeated polling with the same `since` returns the same entries; the listener's own " +
        "ring buffer (capped at 500 firings, oldest dropped) is what bounds memory, not " +
        "draining on read. Pass back the returned `lastSeq` as the next call's `since` to get " +
        "only what's arrived since. Returns immediately even with zero new entries — this is " +
        "a poll, not a blocking wait; call it again later rather than expecting it to hang " +
        "until something happens. Listeners don't survive a Vortex restart. Worked example " +
        "(confirmed live) to watch new/dismissed notifications: vortex_dispatch " +
        'action="onStateChange" args=[["session","notifications"], "__CALLBACK__"], then poll ' +
        "the returned listenerId — a wrong state path (e.g. persistent.notifications, which " +
        "doesn't exist) fails SILENTLY, returning an empty entries array forever rather than " +
        "an error, indistinguishable from 'registered correctly but nothing happened yet' — " +
        "verify your path first with vortex_query path=[...].",
      inputSchema: z.object({
        listenerId: z
          .string()
          .describe("Id returned by the vortex_dispatch call that registered it"),
        since: z
          .number()
          .int()
          .optional()
          .default(0)
          .describe("Only return entries after this seq (e.g. a previous call's lastSeq)"),
      }),
    },
    async ({ listenerId, since }) => ({
      content: [jsonText(control.pollListener(listenerId, since))],
    }),
  );

  server.registerTool(
    "backup_state",
    {
      description:
        "Create a full snapshot of Vortex's settings/persistent/app/user state as a JSON file " +
        "in Vortex's own backup folder (%APPDATA%/vortex/temp/state_backups_full) — the same " +
        "data Vortex's own manual/hourly backups capture, reproduced from the published API " +
        "since the backup function itself isn't exported. Pure read + file write; does not " +
        "touch Vortex's live state. CONFIG/METADATA ONLY: profile definitions, per-mod " +
        "enabled state, load order (nested under persistent, not a top-level key despite " +
        "'persistent' sounding generic), categories, download records — NOT the mod files " +
        "or archives themselves; this alone can't recover deleted mod content, only Vortex's " +
        "record of what was installed/enabled/ordered. There's no matching restore tool " +
        "exposed here — restoring from this file is a manual step via Vortex's own Settings " +
        "> Workarounds UI outside this MCP server's reach.",
      inputSchema: z.object({
        name: z
          .string()
          .optional()
          .describe("Label included in the backup filename; defaults to 'mcp'"),
      }),
    },
    async ({ name }) => {
      const backupPath = await control.backupState(api, name);
      return { content: [{ type: "text", text: `Backup written to ${backupPath}` }] };
    },
  );

  server.registerTool(
    "set_mods_enabled",
    {
      description:
        "Enable or disable a set of mods for a profile (defaults to the active profile). Does " +
        "not deploy. Every modId is checked against the profile's game first: one unknown " +
        "id (list_mods' `id` field, not the display name) fails the whole call with nothing " +
        "changed. Returns what really happened, re-read from the profile afterwards: " +
        "`changed`, `unchanged` (already in the requested state), and `failed` (should have " +
        "changed but didn't — Vortex reports those only as a notification, see " +
        "list_notifications). Pass expectedActiveProfileId to guard against acting on a " +
        "stale assumption about what's currently active, especially relevant when " +
        "profileId is omitted (defaults to whatever's active right now, which may not be " +
        "what you last observed) — see its own param description.",
      inputSchema: z.object({
        modIds: z.array(z.string()).min(1),
        enabled: z.boolean(),
        profileId: z.string().optional(),
        expectedActiveProfileId: expectedContextSchema.expectedActiveProfileId,
      }),
    },
    async ({ modIds, enabled, profileId, expectedActiveProfileId }) => {
      const result = await control.setModsEnabled(api, modIds, enabled, profileId, {
        activeProfileId: expectedActiveProfileId,
      });
      return { content: [jsonText(result)] };
    },
  );

  server.registerTool(
    "deploy_mods",
    {
      description:
        "Deploy the active profile's enabled mods to the game folder — the same operation " +
        "as Vortex's own Deploy button — and wait until it's really done, including the " +
        "LOOT auto-sort that follows (so list_load_order shows the final order afterwards). " +
        "Fails up front instead of deploying when the game is running (also when started " +
        "outside Vortex, found via the OS process list) or a tool started from Vortex is — " +
        "Vortex would skip the deploy and report no error, or get stuck on files the game " +
        "holds open — or another mod operation is in progress. If Vortex stops to ask the " +
        "user something (e.g. files changed outside Vortex), this returns right away with " +
        "blocked: 'dialog' and the dialog's contents; the deploy stays pending until it's " +
        "answered with act_on_ui_dialog. Otherwise returns deployMs and lootSort (done / " +
        "not-started / disabled / timeout).",
      inputSchema: z.object({
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe("How long to wait for the deploy itself; default 120"),
        expectedActiveProfileId: expectedContextSchema.expectedActiveProfileId,
        expectedActiveGameId: expectedContextSchema.expectedActiveGameId,
      }),
    },
    async ({ timeoutSeconds, expectedActiveProfileId, expectedActiveGameId }) => ({
      content: [
        jsonText(
          await control.deployMods(
            api,
            { activeProfileId: expectedActiveProfileId, activeGameId: expectedActiveGameId },
            timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000,
          ),
        ),
      ],
    }),
  );

  server.registerTool(
    "purge_mods",
    {
      description:
        "Purge (undeploy) the active profile's mod files from the game folder — the same " +
        "operation as Vortex's own Purge button — and wait until it's really done. Same " +
        "up-front checks as deploy_mods (fails instead of purging when the game — also " +
        "one started outside Vortex — or a tool started from Vortex is running, or another " +
        "mod operation is in progress) and the same blocked-dialog and timeout behavior. " +
        "Mod enabled states are untouched; deploy_mods puts the files back. Returns purgeMs.",
      inputSchema: z.object({
        allowFallback: z
          .boolean()
          .optional()
          .describe(
            "If the normal purge fails, fall back to removing the files listed in Vortex's " +
              "deployment manifest (vortex.deployment.json); default false",
          ),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe("How long to wait for the purge; default 120"),
        expectedActiveProfileId: expectedContextSchema.expectedActiveProfileId,
        expectedActiveGameId: expectedContextSchema.expectedActiveGameId,
      }),
    },
    async ({ allowFallback, timeoutSeconds, expectedActiveProfileId, expectedActiveGameId }) => ({
      content: [
        jsonText(
          await control.purgeMods(
            api,
            { activeProfileId: expectedActiveProfileId, activeGameId: expectedActiveGameId },
            timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000,
            allowFallback,
          ),
        ),
      ],
    }),
  );

  server.registerTool(
    "launch_game",
    {
      description:
        "Launch a game's configured primary tool (e.g. SKSE, or the vanilla exe if none " +
        "is set) — the same operation as Vortex's own 'Play' button, including its " +
        "suggestDeploy check, which can surface a blocking dialog (see list_dialogs/" +
        "vortex_dispatch's closeDialog) if files changed outside Vortex since the last " +
        "deploy. Throws if the game has no primary tool configured.",
      inputSchema: z.object({
        gameId: z.string().optional().describe("Game id; defaults to the active game"),
        expectedActiveGameId: expectedContextSchema.expectedActiveGameId,
      }),
    },
    async ({ gameId, expectedActiveGameId }) => {
      await control.launchGame(api, gameId, { activeGameId: expectedActiveGameId });
      return { content: [{ type: "text", text: `Launched ${gameId ?? "active game"}` }] };
    },
  );

  server.registerTool(
    "vortex_restart",
    {
      description:
        "Restart Vortex via its own graceful relaunch (same path as Vortex's 'Restart now' " +
        "button): closes windows and lets Vortex's normal shutdown sequence finish — " +
        "finalizing in-progress operations, flushing its database — before actually quitting. " +
        "Not a hard process kill. The MCP connection drops during restart and this server " +
        "reconnects automatically once Vortex is back up.",
      inputSchema: z.object({}),
    },
    async () => {
      // Respond before relaunching so the client sees this call succeed — win.close()
      // in Vortex's main process is asynchronous, but give the HTTP response a moment
      // to flush before triggering it regardless.
      setTimeout(() => control.restartVortex(), 200);
      return { content: [{ type: "text", text: "Restarting Vortex..." }] };
    },
  );
}

function isTokenAuthorized(req: http.IncomingMessage): boolean {
  if (TOKEN === undefined) {
    return true;
  }
  return req.headers.authorization === `Bearer ${TOKEN}`;
}

function createMcpServer(api: IExtensionApi): McpServer {
  const server = new McpServer({ name: "vortex-mcp", version: "0.1.0" });
  registerReadTools(server, api);
  // Fail closed: writes (profile switch, mod enable/disable, deploy, purge, install,
  // game activation) are only ever registered — let alone reachable — when an operator
  // has explicitly opted in by setting a token. No token means no write tool exists to call.
  if (TOKEN !== undefined) {
    registerWriteTools(server, api);
  }
  return server;
}

export function startMcpServer(api: IExtensionApi): http.Server {
  if (TOKEN === undefined) {
    log("warn", "[vortex-mcp] VORTEX_MCP_TOKEN not set — write tools disabled, read-only mode");
  }

  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();

  // One bridge executor (and its job queue) for the life of this server:
  // iheanyi async jobs must stay pollable across requests via vortex_job.
  const bridgeExecutor = createBridgeExecutor(api);

  const httpServer = http.createServer(async (req, res) => {
    // iheanyi-compatible bridge surface (POST /rpc) on the SAME server/port
    // and token as MCP. The localhost Host/Origin validators run first;
    // handleBridgeRpcRequest then applies the stricter iheanyi checks
    // (127.0.0.1 host, no Origin, constant-time token, 64 KiB body).
    if (req.url === "/rpc") {
      if (!validateHost(req, res) || !validateOrigin(req, res)) {
        return;
      }
      await handleBridgeRpcRequest(req, res, bridgeExecutor, TOKEN);
      return;
    }

    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    if (!validateHost(req, res) || !validateOrigin(req, res)) {
      return;
    }

    if (!isTokenAuthorized(req)) {
      res
        .writeHead(403, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "forbidden" }));
      return;
    }

    // Stateless: a fresh server and transport per request, no session bookkeeping — matches
    // the 2026-07-28 MCP spec, which dropped the initialize handshake / session id.
    const server = createMcpServer(api);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });

  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      log("warn", "[vortex-mcp] port already in use, assuming a prior instance is running", {
        port: PORT,
      });
      return;
    }
    log("error", "[vortex-mcp] HTTP server error", { message: err.message });
  });

  httpServer.listen(PORT, HOST, () => {
    log("info", "[vortex-mcp] MCP server listening", {
      url: `http://${HOST}:${PORT}/mcp`,
      bridgeRpcUrl: `http://${HOST}:${PORT}/rpc`,
    });
    try {
      writeBridgeFiles(PORT, TOKEN);
    } catch (err) {
      log("warn", "[vortex-mcp] failed to write bridge discovery file", {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return httpServer;
}
