import { request as httpsRequest } from "node:https";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { types } from "@nexusmods/vortex-api";

import * as control from "./vortexControl";

// ---------------------------------------------------------------------------
// Attribution: iheanyi bridge surface, adapted (not copied wholesale).
//
// The `POST /rpc` `{operation, input}` protocol, operation names/schemas,
// async job model, and Nexus fallback behavior implemented here are adapted
// from the MIT-licensed iheanyi/nexusmods-mcp project by Iheanyi Ekechukwu:
//   - vortex-extension/bridge.ts    (HTTP envelope, host/token/body checks)
//   - vortex-extension/operations.ts (executor over the Vortex API)
//   - vortex-extension/jobs.ts       (one-mutation-at-a-time job queue)
//   - vortex-extension/types.ts      (narrow structural Vortex types)
//   - src/operations.ts              (operation schemas, paginate)
//   - src/nexus.ts                   (fixed-host Nexus HTTPS fallback)
//   - src/errors.ts, src/security.ts (public errors, constant-time token)
//
// MIT notice (required): Copyright (c) Iheanyi Ekechukwu. Permission is
// hereby granted, free of charge, to any person obtaining a copy of this
// software to use, copy, modify, merge, publish, distribute, sublicense,
// and/or sell copies, subject to including the copyright and permission
// notice in all copies or substantial portions. THE SOFTWARE IS PROVIDED
// "AS IS", WITHOUT WARRANTY OF ANY KIND.
//
// This package as a whole stays GPL-3.0-only: the adapted protocol code is
// reimplemented against alandtse/vortex-mcp's own control layer
// (setModsEnabled/deployMods/dispatchAction) instead of iheanyi's standalone
// executor, and it is served from the same HTTP server/port (default 3701)
// and the same VORTEX_MCP_TOKEN as the MCP endpoint. The bridge descriptor
// files are still written by bridgeFile.ts; this module starts no server.
// ---------------------------------------------------------------------------

type IExtensionApi = types.IExtensionApi;

// Adapted from iheanyi src/errors.ts (MIT): never forward arbitrary SDK/HTTP
// error messages to a caller; they may contain credentials.
export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function publicError(error: unknown): {
  code: string;
  message: string;
  [key: string]: unknown;
} {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message, ...error.details };
  }
  return { code: "operation_failed", message: "Operation failed. Check Vortex for details." };
}

// Constant-time bearer comparison, adapted from iheanyi src/security.ts.
export function tokenMatches(value: string | null | undefined, token: string): boolean {
  const actual = Buffer.from(value ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Operation schemas: same operation names and input fields as iheanyi
// src/operations.ts / vortex-extension executor, so existing bridge clients
// (facade bridge-client, nexusmods-mcp) work unchanged against this server.
const gameDomain = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,99}$/)
  .describe("Nexus game domain, e.g. skyrimspecialedition.");
const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const localId = z.string().min(1).max(200);
const globalId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .describe("Global API v3 identifier string, not the game-scoped website ID.");
const page = {
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
};
const gameMod = { game: gameDomain, modId: positiveId };
const profileMod = {
  profileId: localId,
  modId: localId.describe("Vortex local mod ID; get it from vortex_mods."),
};

export const bridgeSchemas = {
  nexus_account: z.object({}),
  nexus_games: z.object({ query: z.string().max(100).optional(), ...page }),
  nexus_mod: z.object(gameMod),
  nexus_mod_files: z.object({ ...gameMod, ...page }),
  nexus_mod_feed: z.object({
    game: gameDomain,
    feed: z.enum(["trending", "latest_added", "latest_updated"]).default("trending"),
  }),
  nexus_download_links: z
    .object({
      ...gameMod,
      fileId: positiveId,
      key: z.string().min(1).max(1024).optional(),
      expires: positiveId.optional(),
    })
    .refine(
      (v) => (v.key === undefined) === (v.expires === undefined),
      "Provide key and expires together.",
    ),
  nexus_v3_mod: z.object(gameMod),
  nexus_v3_files: z.object({ modUid: globalId }),
  nexus_v3_file_version: z.object({ game: gameDomain, fileId: positiveId }),
  nexus_v3_dependencies: z.object({
    fileVersionId: globalId,
    resolved: z.boolean().default(false),
  }),
  vortex_status: z.object({}),
  vortex_download_root: z.object({}),
  vortex_window_quiet: z.object({
    holdMs: z.number().int().min(250).max(120_000).optional(),
    release: z.boolean().optional(),
  }),
  vortex_dom_click: z.object({
    text: z.string().min(1).max(80),
    timeoutMs: z.number().int().positive().max(60_000).optional(),
  }),
  vortex_games: z.object({}),
  vortex_profiles: z.object({ gameId: localId.optional() }),
  vortex_mods: z.object({ profileId: localId, ...page }),
  vortex_downloads: z.object({ gameId: localId.optional(), ...page }),
  vortex_download_mod: z.object({
    gameId: localId.describe("Vortex game ID, e.g. skyrimse; get it from vortex_games."),
    modId: positiveId,
    fileId: positiveId,
  }),
  vortex_download_nxm: z.object({ ...gameMod, fileId: positiveId }),
  vortex_install_download: z.object({ downloadId: localId, profileId: localId }),
  vortex_set_mod_enabled: z.object({ ...profileMod, enabled: z.boolean() }),
  vortex_deploy: z.object({ profileId: localId }),
  vortex_remove_mod: z.object(profileMod),
  vortex_job: z.object({ jobId: z.string().uuid() }),
} as const;

export type BridgeOperation = keyof typeof bridgeSchemas;
export type BridgeInput<K extends BridgeOperation> = z.infer<(typeof bridgeSchemas)[K]>;
export type BridgeExecutor = (operation: BridgeOperation, input: unknown) => Promise<unknown>;

export const bridgeMutations = new Set<BridgeOperation>([
  "vortex_download_mod",
  "vortex_download_nxm",
  "vortex_install_download",
  "vortex_dom_click",
  "vortex_set_mod_enabled",
  "vortex_deploy",
  "vortex_remove_mod",
]);

export function parseBridgeInput<K extends BridgeOperation>(
  operation: K,
  input: unknown,
): BridgeInput<K> {
  const result = bridgeSchemas[operation].safeParse(input);
  if (!result.success) {
    throw new AppError("invalid_input", "Invalid operation parameters.");
  }
  return result.data as BridgeInput<K>;
}

export function paginate<T>(
  items: T[],
  offset: number,
  limit: number,
): {
  items: T[];
  total: number;
  nextOffset: number | null;
} {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

// Async job queue: adapted from iheanyi vortex-extension/jobs.ts. One
// mutation at a time; a hung installer stays running and blocks later
// mutations instead of risking a silent double-apply on retry.
export interface BridgeJob {
  jobId: string;
  operation: string;
  state: "queued" | "running" | "succeeded" | "failed";
  createdAt: string;
  finishedAt?: string;
  result?: unknown;
  error?: ReturnType<typeof publicError>;
}

export class BridgeJobs {
  private readonly jobs = new Map<string, BridgeJob>();
  private tail: Promise<void> = Promise.resolve();
  private active = 0;

  enqueue(operation: string, run: () => Promise<unknown>): BridgeJob {
    if (this.active >= 20) {
      throw new AppError("queue_full", "Vortex has 20 pending jobs. Wait for them to finish.", 429);
    }
    if (this.jobs.size >= 100) {
      const oldest = [...this.jobs.values()].find(
        (j) => j.state === "succeeded" || j.state === "failed",
      );
      if (oldest) {
        this.jobs.delete(oldest.jobId);
      }
    }
    const job: BridgeJob = {
      jobId: randomUUID(),
      operation,
      state: "queued",
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.jobId, job);
    this.active++;
    this.tail = this.tail.then(async () => {
      job.state = "running";
      try {
        job.result = await run();
        job.state = "succeeded";
      } catch (err) {
        job.error = publicError(err);
        job.state = "failed";
      } finally {
        job.finishedAt = new Date().toISOString();
        this.active--;
      }
    });
    return { ...job };
  }

  get(id: string): BridgeJob {
    const job = this.jobs.get(id);
    if (!job) {
      throw new AppError(
        "job_not_found",
        "Job not found; it may have expired or Vortex restarted.",
        404,
      );
    }
    return { ...job };
  }
}

// --- Nexus account handling (credential-safe) -------------------------------
// Adapted from iheanyi vortex-extension/operations.ts accountStatus /
// sessionAuth. Only presence/method of credentials is ever reported, never
// the credential values themselves (matching mcpServer's redaction floor).

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

interface NexusAccountState {
  apiKey?: string;
  oauthToken?: string;
  userInfo: UnknownRecord;
}

function readState(api: IExtensionApi): UnknownRecord {
  const getter = (api as unknown as { getState?: () => unknown }).getState;
  if (typeof getter === "function") {
    return asRecord(getter.call(api)) ?? {};
  }
  const store = (api as unknown as { store?: { getState?: () => unknown } }).store;
  return asRecord(store?.getState?.()) ?? {};
}

function nexusAccount(state: UnknownRecord): NexusAccountState {
  const confidential = asRecord(state["confidential"]);
  const account = asRecord(asRecord(confidential?.["account"])?.["nexus"]);
  const oauth = asRecord(account?.["OAuthCredentials"]);
  const oauthToken = typeof oauth?.["token"] === "string" ? oauth["token"] : undefined;
  const apiKey = typeof account?.["APIKey"] === "string" ? account["APIKey"] : undefined;
  const persistent = asRecord(state["persistent"]);
  const nexus = asRecord(persistent?.["nexus"]);
  return { apiKey, oauthToken, userInfo: asRecord(nexus?.["userInfo"]) ?? {} };
}

export function sanitizeAccount(value: unknown): UnknownRecord {
  const user = asRecord(value) ?? {};
  return {
    userId: user["user_id"] ?? user["userId"],
    name: user["name"] ?? user["username"],
    premium: user["is_premium"] ?? user["isPremium"],
    supporter: user["is_supporter"] ?? user["isSupporter"],
  };
}

export function accountStatus(api: IExtensionApi): UnknownRecord {
  const account = nexusAccount(readState(api));
  return {
    authenticated: Boolean(account.oauthToken || account.apiKey),
    source: "vortex",
    method: account.oauthToken ? "oauth" : account.apiKey ? "api-key" : null,
    ...sanitizeAccount(account.userInfo),
  };
}

function tokenExpiresSoon(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
      exp?: number;
    };
    return typeof payload.exp === "number" && payload.exp * 1000 <= Date.now() + 30_000;
  } catch {
    return false;
  }
}

export type NexusAuth = { apiKey: string } | { bearer: string };
export interface NexusResponse {
  data: unknown;
  rateLimit: Record<string, string>;
}
export type NexusRequest = (
  path: string,
  auth?: NexusAuth,
  signal?: AbortSignal,
) => Promise<NexusResponse>;

// Fixed upstream, no redirects: session credentials can never be sent to
// another host. Adapted from iheanyi src/nexus.ts requestNexus.
export const requestNexus: NexusRequest = (path, auth, signal) =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `nexus-vortex-mcp-bridge/1.2.0 (${process.platform}; ${process.arch}) Node/${process.versions.node}`,
      application_name: "nexusmods-mcp",
      application_version: "1.2.0",
    };
    if (auth) {
      if ("apiKey" in auth) {
        headers["apikey"] = auth.apiKey;
      } else {
        headers["authorization"] = `Bearer ${auth.bearer}`;
      }
    }
    const req = httpsRequest(
      { hostname: "api.nexusmods.com", port: 443, path, method: "GET", headers, signal },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            req.destroy(new AppError("response_too_large", "Nexus response exceeded 8 MiB.", 502));
          } else {
            chunks.push(chunk);
          }
        });
        res.on("error", () =>
          reject(new AppError("upstream_unavailable", "Nexus response was interrupted.", 502)),
        );
        res.on("end", () => {
          const rateLimit: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            if ((key.startsWith("x-rl-") || key === "retry-after") && typeof value === "string") {
              rateLimit[key] = value;
            }
          }
          const status = res.statusCode ?? 502;
          if (status < 200 || status >= 300) {
            const messages: Record<number, string> = {
              401: "Nexus authentication expired or is invalid. Sign in again in Vortex or check your API key.",
              403: "Nexus denied access. Downloads may require Premium or a website-generated NXM key and expiry.",
              404: "Nexus resource was not found. Check the game domain and identifier type.",
              410: "The website download link expired. Obtain a new NXM link.",
              429: "Nexus rate limit reached. Wait until the reported reset; no automatic retry was attempted.",
            };
            reject(
              new AppError(
                `nexus_http_${status}`,
                messages[status] ?? `Nexus returned HTTP ${status}.`,
                status,
                {
                  rateLimit,
                },
              ),
            );
            return;
          }
          try {
            resolve({ data: JSON.parse(Buffer.concat(chunks).toString("utf8")), rateLimit });
          } catch {
            reject(new AppError("invalid_upstream_response", "Nexus returned invalid JSON.", 502));
          }
        });
      },
    );
    req.setTimeout(30_000, () =>
      req.destroy(new AppError("upstream_timeout", "Nexus request timed out.", 504)),
    );
    req.on("error", (err) =>
      reject(
        err instanceof AppError
          ? err
          : new AppError("upstream_unavailable", "Could not reach Nexus Mods.", 502),
      ),
    );
    req.end();
  });

// Paths are constructed only from validated IDs; no generic request tool.
export function nexusPath(operation: BridgeOperation, input: unknown): string {
  switch (operation) {
    case "nexus_account":
      return "/v1/users/validate.json";
    case "nexus_games":
      return "/v1/games.json";
    case "nexus_mod": {
      const a = parseBridgeInput(operation, input);
      return `/v1/games/${a.game}/mods/${a.modId}.json`;
    }
    case "nexus_mod_files": {
      const a = parseBridgeInput(operation, input);
      return `/v1/games/${a.game}/mods/${a.modId}/files.json`;
    }
    case "nexus_mod_feed": {
      const a = parseBridgeInput(operation, input);
      return `/v1/games/${a.game}/mods/${a.feed === "trending" ? "trending" : a.feed}.json`;
    }
    case "nexus_download_links": {
      const a = parseBridgeInput(operation, input);
      const query = a.key
        ? `?${new URLSearchParams({ key: a.key, expires: String(a.expires) })}`
        : "";
      return `/v1/games/${a.game}/mods/${a.modId}/files/${a.fileId}/download_link.json${query}`;
    }
    case "nexus_v3_mod": {
      const a = parseBridgeInput(operation, input);
      return `/v3/games/${a.game}/mods/${a.modId}`;
    }
    case "nexus_v3_files": {
      const a = parseBridgeInput(operation, input);
      return `/v3/mods/${a.modUid}/files`;
    }
    case "nexus_v3_file_version": {
      const a = parseBridgeInput(operation, input);
      return `/v3/games/${a.game}/mod-file-versions/${a.fileId}`;
    }
    case "nexus_v3_dependencies": {
      const a = parseBridgeInput(operation, input);
      return `/v3/mod-file-versions/${a.fileVersionId}/dependencies${a.resolved ? "/ranges/materialized" : ""}`;
    }
    default:
      throw new AppError("unsupported_operation", "This operation requires the Vortex bridge.");
  }
}

function projectNexus(
  operation: BridgeOperation,
  input: unknown,
  response: NexusResponse,
): unknown {
  const { data, rateLimit } = response;
  if (operation === "nexus_account") {
    return { authenticated: true, source: "api-key", ...sanitizeAccount(data), rateLimit };
  }
  if (operation === "nexus_games") {
    const a = parseBridgeInput(operation, input);
    if (!Array.isArray(data)) {
      throw new AppError("invalid_upstream_response", "Expected a Nexus games array.", 502);
    }
    const query = a.query?.toLowerCase();
    const games = data.filter(
      (v) =>
        !query ||
        `${(v as UnknownRecord)["name"] ?? ""} ${(v as UnknownRecord)["domain_name"] ?? ""}`
          .toLowerCase()
          .includes(query),
    );
    return { ...paginate(games, a.offset, a.limit), rateLimit };
  }
  if (operation === "nexus_mod_files") {
    const a = parseBridgeInput(operation, input);
    const result = asRecord(data);
    if (!result || !Array.isArray(result["files"])) {
      throw new AppError("invalid_upstream_response", "Expected a Nexus files array.", 502);
    }
    return {
      ...paginate(result["files"] as unknown[], a.offset, a.limit),
      fileUpdates: result["file_updates"],
      rateLimit,
    };
  }
  return { data, rateLimit };
}

// True when Vortex already has a live download for this file. Direct-download
// enabled files (and premium accounts) skip the free-user dialog entirely, so
// the nxm trigger has to watch state as well as the DOM.
const ACTIVE_DOWNLOAD_STATES = new Set(["init", "started", "finalizing", "redirect", "finished"]);

function hasActiveNexusDownload(state: UnknownRecord, fileId: number): boolean {
  const files = asRecord(asRecord(asRecord(state["persistent"])?.["downloads"])?.["files"]);
  if (!files) return false;
  return Object.values(files).some((raw) => {
    const d = asRecord(raw);
    if (!d) return false;
    const stateName = d["state"];
    if (typeof stateName !== "string" || !ACTIVE_DOWNLOAD_STATES.has(stateName)) return false;
    const ids = asRecord(asRecord(asRecord(d["modInfo"])?.["nexus"])?.["ids"]);
    return Number(ids?.["fileId"]) === fileId;
  });
}

function isClickableButton(b: HTMLElement): boolean {
  if ((b as HTMLButtonElement).disabled === true) return false;
  if (typeof b.getBoundingClientRect === "function") {
    const rect = b.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

// Press a Vortex dialog button by visible text; null when it never appears or
// the caller's stop condition fires first.
async function clickDialogButton(
  re: RegExp,
  ms: number,
  stop?: () => boolean,
): Promise<HTMLElement | null> {
  if (typeof document === "undefined") return null;
  const deadline = Date.now() + ms;
  for (;;) {
    if (stop?.()) return null;
    // Keep Vortex behind other windows for the whole dialog lifetime: the flash
    // happens when Vortex activates itself at modal open, before any click.
    quietVortexWindow();
    const btn = [...document.querySelectorAll("button")].find(
      (b) => isClickableButton(b) && re.test(b.textContent ?? ""),
    );
    if (btn) {
      btn.click();
      quietVortexWindow();
      return btn;
    }
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
}

type WindowApi = Record<string, unknown>;
type QuietPatch = {
  api: WindowApi;
  originals: Map<string, unknown>;
  wrappers: Map<string, unknown>;
  timer: ReturnType<typeof setTimeout> | null;
};

const QUIET_METHODS = ["show", "focus", "restore", "moveTop"] as const;
const DEFAULT_QUIET_MS = 15_000;

let quietPatch: QuietPatch | null = null;

function windowApi(): WindowApi | null {
  const g = globalThis as { window?: { api?: { window?: unknown } } };
  const api = g.window?.api?.window;
  return api !== null && typeof api === "object" ? (api as WindowApi) : null;
}

/**
 * Keep Vortex from raising itself while a bridge-driven dialog is open.
 *
 * The renderer's bringToFront path calls window.api.window.setAlwaysOnTop(id,
 * true) -> show(id) -> setAlwaysOnTop(id, false). Patching those methods to
 * resolved promises suppresses the raise without touching the main process or
 * requiring @electron/remote (which hangs this renderer). Manual activation
 * from the taskbar still works because it does not go through these methods.
 */
function quietVortexWindow(holdMs = DEFAULT_QUIET_MS): boolean {
  const api = windowApi();
  if (!api) return false;
  if (!quietPatch || quietPatch.api !== api) {
    releaseQuietWindow();
    const originals = new Map<string, unknown>();
    const wrappers = new Map<string, unknown>();
    for (const name of QUIET_METHODS) {
      const original = api[name];
      if (typeof original !== "function") continue;
      const wrapper = (): Promise<void> => Promise.resolve();
      originals.set(name, original);
      wrappers.set(name, wrapper);
      api[name] = wrapper;
    }
    const originalTop = api["setAlwaysOnTop"];
    if (typeof originalTop === "function") {
      const wrapper = (id: string, alwaysOnTop: boolean): Promise<unknown> =>
        alwaysOnTop
          ? Promise.resolve()
          : (originalTop as (id: string, alwaysOnTop: boolean) => Promise<unknown>)(
              id,
              alwaysOnTop,
            );
      originals.set("setAlwaysOnTop", originalTop);
      wrappers.set("setAlwaysOnTop", wrapper);
      api["setAlwaysOnTop"] = wrapper;
    }
    if (wrappers.size === 0) return false;
    quietPatch = { api, originals, wrappers, timer: null };
  }
  const patch = quietPatch;
  if (patch.timer !== null) clearTimeout(patch.timer);
  const bounded = Math.min(Math.max(holdMs, 250), 120_000);
  patch.timer = setTimeout(() => releaseQuietWindow(), bounded);
  patch.timer.unref?.();
  return true;
}

function releaseQuietWindow(): boolean {
  const patch = quietPatch;
  if (!patch) return false;
  if (patch.timer !== null) clearTimeout(patch.timer);
  for (const [name, wrapper] of patch.wrappers) {
    if (patch.api[name] === wrapper) patch.api[name] = patch.originals.get(name);
  }
  quietPatch = null;
  return true;
}

// Ask Vortex to refresh a soon-expiring OAuth token, then re-read state.
// The refresh token itself is never copied or used here (iheanyi behavior).
async function sessionAuth(api: IExtensionApi): Promise<NexusAuth> {
  let account = nexusAccount(readState(api));
  const token = account.oauthToken;
  if (token && tokenExpiresSoon(token)) {
    try {
      (api.events as unknown as { emit: (name: string) => void }).emit("refresh-user-info");
    } catch {
      // Observation below still applies; refresh is best-effort here.
    }
    const deadline = Date.now() + 10_000;
    do {
      await new Promise((resolve) => setTimeout(resolve, 100));
      account = nexusAccount(readState(api));
      if (account.oauthToken !== token) {
        break;
      }
    } while (Date.now() < deadline);
  }
  account = nexusAccount(readState(api));
  const fresh = account.oauthToken;
  if (fresh) {
    if (tokenExpiresSoon(fresh)) {
      throw new AppError(
        "auth_expired",
        "Vortex has not refreshed its session. Refresh/sign in inside Vortex, then retry this read.",
        401,
      );
    }
    return { bearer: fresh };
  }
  if (account.apiKey) {
    return { apiKey: account.apiKey };
  }
  throw new AppError("not_authenticated", "Sign in to Nexus Mods inside Vortex.", 401);
}

// --- Executor -----------------------------------------------------------------

function profilesOf(state: UnknownRecord): Record<string, UnknownRecord> {
  const persistent = asRecord(state["persistent"]);
  return (asRecord(persistent?.["profiles"]) ?? {}) as Record<string, UnknownRecord>;
}

function profileOrThrow(state: UnknownRecord, id: string, active = false): UnknownRecord {
  const found = profilesOf(state)[id];
  if (!found) {
    throw new AppError("profile_not_found", "Vortex profile does not exist.", 404);
  }
  if (active) {
    const settings = asRecord(state["settings"]);
    const profileSettings = asRecord(settings?.["profiles"]);
    // Vortex keeps nextProfileId equal to activeProfileId once a switch settles.
    if (profileSettings?.["activeProfileId"] !== id || profileSettings?.["nextProfileId"] !== id) {
      throw new AppError(
        "profile_not_active",
        "Activate this profile in Vortex and wait for the switch to finish before mutating mods.",
        409,
      );
    }
  }
  return found;
}

function installedModOrThrow(state: UnknownRecord, gameId: string, modId: string): UnknownRecord {
  const persistent = asRecord(state["persistent"]);
  const mods = asRecord(asRecord(persistent?.["mods"])?.[gameId]);
  const mod = asRecord(mods?.[modId]);
  if (!mod || mod["state"] !== "installed") {
    throw new AppError(
      "mod_not_installed",
      "No installed mod with that local ID in this game.",
      404,
    );
  }
  return mod;
}

function requireEvent(api: IExtensionApi, event: string): void {
  const events = api.events as unknown as {
    eventNames?: () => string[];
    listenerCount?: (name: string) => number;
  };
  const known =
    (typeof events.eventNames === "function" && events.eventNames().includes(event)) ||
    (typeof events.listenerCount === "function" && events.listenerCount(event) > 0);
  if (!known) {
    throw new AppError(
      "unsupported_vortex_version",
      `Vortex does not provide ${event}. Update Vortex.`,
      501,
    );
  }
}

function extFunction(
  api: IExtensionApi,
  name: string,
): ((...args: never[]) => Promise<unknown>) | undefined {
  const ext = asRecord(api.ext as unknown);
  const fn = ext?.[name];
  return typeof fn === "function" ? (fn as (...args: never[]) => Promise<unknown>) : undefined;
}

async function callbackEvent(api: IExtensionApi, event: string, args: unknown[]): Promise<unknown> {
  requireEvent(api, event);
  // alandtse dispatchAction owns the __CALLBACK__ sentinel convention
  // (await completion, dialog-blocked early return); reuse it instead of a
  // second hand-rolled emit+callback path.
  return control.dispatchAction(api, event, [...args, "__CALLBACK__"]);
}

export interface BridgeExecutorDeps {
  jobs?: BridgeJobs;
  nexusRequest?: NexusRequest;
}

export function createBridgeExecutor(
  api: IExtensionApi,
  deps: BridgeExecutorDeps = {},
): BridgeExecutor {
  const jobs = deps.jobs ?? new BridgeJobs();
  const upstream = deps.nexusRequest ?? requestNexus;

  return async (operation, input) => {
    // Revalidate at the Vortex boundary as well as in the HTTP layer.
    parseBridgeInput(operation, input);
    const state = readState(api);

    switch (operation) {
      case "nexus_account":
        return accountStatus(api);
      case "nexus_mod": {
        const a = parseBridgeInput(operation, input);
        if (!accountStatus(api)["authenticated"]) {
          throw new AppError("not_authenticated", "Sign in to Nexus Mods inside Vortex.", 401);
        }
        const nexusGetModInfo = extFunction(api, "nexusGetModInfo");
        if (nexusGetModInfo) {
          const data = await nexusGetModInfo(a.game as never, a.modId as never);
          if (!data || typeof data !== "object" || Object.keys(data).length === 0) {
            throw new AppError(
              "vortex_read_failed",
              "Vortex could not retrieve the mod. Check its notifications.",
              502,
            );
          }
          return { data, source: "vortex-client" };
        }
        break;
      }
      case "nexus_mod_files": {
        const a = parseBridgeInput(operation, input);
        if (!accountStatus(api)["authenticated"]) {
          throw new AppError("not_authenticated", "Sign in to Nexus Mods inside Vortex.", 401);
        }
        const nexusGetModFiles = extFunction(api, "nexusGetModFiles");
        if (nexusGetModFiles) {
          const files = (await nexusGetModFiles(a.game as never, a.modId as never)) as unknown[];
          return { ...paginate(files, a.offset, a.limit), source: "vortex-client" };
        }
        break;
      }
      case "nexus_mod_feed": {
        const a = parseBridgeInput(operation, input);
        if (!accountStatus(api)["authenticated"]) {
          throw new AppError("not_authenticated", "Sign in to Nexus Mods inside Vortex.", 401);
        }
        if (a.feed === "trending") {
          const fn = extFunction(api, "nexusGetTrendingMods");
          if (fn) return { data: await fn(a.game as never), source: "vortex-client" };
        }
        if (a.feed === "latest_added") {
          const fn = extFunction(api, "nexusGetLatestMods");
          if (fn) return { data: await fn(a.game as never), source: "vortex-client" };
        }
        break;
      }
      case "vortex_status": {
        const settings = asRecord(state["settings"]);
        const profileSettings = asRecord(settings?.["profiles"]);
        return {
          ...accountStatus(api),
          bridgeVersion: "1.2.0",
          activeProfileId: profileSettings?.["activeProfileId"] ?? null,
        };
      }
      case "vortex_games": {
        const settings = asRecord(state["settings"]);
        const gameMode = asRecord(settings?.["gameMode"]);
        const discovered = asRecord(gameMode?.["discovered"]) ?? {};
        const session = asRecord(state["session"]);
        const sessionGameMode = asRecord(session?.["gameMode"]);
        const known = (
          Array.isArray(sessionGameMode?.["known"]) ? sessionGameMode["known"] : []
        ) as UnknownRecord[];
        return {
          items: Object.entries(discovered)
            .filter(([, g]) => asRecord(g)?.["path"])
            .map(([gameId, g]) => {
              const record = asRecord(g) ?? {};
              const game = known.find((k) => k["id"] === gameId);
              const details = asRecord(game?.["details"]);
              return {
                gameId,
                name: record["name"] ?? game?.["name"] ?? gameId,
                nexusDomain: details?.["nexusPageId"] ?? gameId,
              };
            }),
        };
      }
      case "vortex_profiles": {
        const a = parseBridgeInput(operation, input);
        const settings = asRecord(state["settings"]);
        const profileSettings = asRecord(settings?.["profiles"]);
        return {
          items: Object.entries(profilesOf(state))
            .filter(([, p]) => !a.gameId || p["gameId"] === a.gameId)
            .map(([profileId, p]) => ({
              profileId,
              name: p["name"],
              gameId: p["gameId"],
              active: profileSettings?.["activeProfileId"] === profileId,
            })),
        };
      }
      case "vortex_mods": {
        const a = parseBridgeInput(operation, input);
        const profile = profileOrThrow(state, a.profileId);
        const gameId = String(profile["gameId"] ?? "");
        const persistent = asRecord(state["persistent"]);
        const mods = asRecord(asRecord(persistent?.["mods"])?.[gameId]) ?? {};
        const modState = asRecord(profile["modState"]) ?? {};
        return paginate(
          Object.entries(mods).map(([modId, raw]) => {
            const mod = asRecord(raw) ?? {};
            const attributes = asRecord(mod["attributes"]) ?? {};
            return {
              modId,
              name: attributes["customFileName"] ?? attributes["name"] ?? modId,
              state: mod["state"],
              enabled: asRecord(modState[modId])?.["enabled"] ?? false,
              nexusModId: attributes["modId"],
              nexusFileId: attributes["fileId"],
              version: attributes["version"],
            };
          }),
          a.offset,
          a.limit,
        );
      }
      case "vortex_downloads": {
        const a = parseBridgeInput(operation, input);
        const persistent = asRecord(state["persistent"]);
        const downloads = asRecord(persistent?.["downloads"]);
        const files = asRecord(downloads?.["files"]) ?? {};
        const rows = Object.entries(files)
          .filter(([, raw]) => {
            const d = asRecord(raw) ?? {};
            return (
              !a.gameId ||
              (Array.isArray(d["game"]) ? d["game"].includes(a.gameId) : d["game"] === a.gameId)
            );
          })
          .map(([downloadId, raw]) => {
            const d = asRecord(raw) ?? {};
            const modInfo = asRecord(d["modInfo"]);
            const nexus = asRecord(modInfo?.["nexus"]);
            const ids = asRecord(nexus?.["ids"]);
            // No signed URLs. Local path and hash are exposed so the facade can
            // copy the finished Vortex download and verify its MD5.
            return {
              downloadId,
              state: d["state"],
              gameIds: d["game"],
              size: d["size"],
              received: d["received"],
              nexusModId: ids?.["modId"],
              nexusFileId: ids?.["fileId"],
              path: d["localPath"] ?? null,
              md5: d["fileMD5"] ?? null,
            };
          });
        return paginate(rows, a.offset, a.limit);
      }
      case "vortex_job":
        return jobs.get(parseBridgeInput(operation, input).jobId);
      case "vortex_download_mod": {
        const a = parseBridgeInput(operation, input);
        const settings = asRecord(state["settings"]);
        const gameMode = asRecord(settings?.["gameMode"]);
        const discovered = asRecord(gameMode?.["discovered"]);
        if (!asRecord(discovered?.[a.gameId])?.["path"]) {
          throw new AppError(
            "game_not_discovered",
            "Discover/manage this game in Vortex first.",
            409,
          );
        }
        const nexusDownload = extFunction(api, "nexusDownload");
        if (!nexusDownload) {
          throw new AppError(
            "unsupported_vortex_version",
            "Vortex Nexus integration is unavailable.",
            501,
          );
        }
        return jobs.enqueue(operation, async () => {
          const downloadId = await nexusDownload(
            a.gameId as never,
            a.modId as never,
            a.fileId as never,
            undefined as never,
            false as never,
          );
          if (!downloadId) {
            throw new AppError(
              "download_canceled",
              "Vortex did not start a download. Check its dialogs and notifications.",
            );
          }
          return { downloadId, note: "Check vortex_downloads for completion before installing." };
        });
      }
      case "vortex_install_download": {
        quietVortexWindow();
        const a = parseBridgeInput(operation, input);
        const validate = (): void => {
          const current = readState(api);
          const profile = profileOrThrow(current, a.profileId, true);
          const persistent = asRecord(current["persistent"]);
          const downloads = asRecord(asRecord(persistent?.["downloads"])?.["files"]);
          const dl = asRecord(downloads?.[a.downloadId]);
          if (!dl || dl["state"] !== "finished") {
            throw new AppError(
              "download_not_finished",
              "Download must be finished before installation.",
              409,
            );
          }
          const belongs = Array.isArray(dl["game"])
            ? dl["game"].includes(profile["gameId"])
            : dl["game"] === profile["gameId"];
          if (!belongs) {
            throw new AppError(
              "game_mismatch",
              "Download belongs to a different game than this profile.",
              409,
            );
          }
        };
        validate();
        requireEvent(api, "start-install-download");
        return jobs.enqueue(operation, async () => {
          validate();
          // Vortex may ask "Install options" (replace vs variant) while the
          // event is in flight; press the default Replace/Continue ourselves so
          // installs stay hands-off. Stop polling as soon as the install settles.
          let settled = false;
          const installPromise = callbackEvent(api, "start-install-download", [
            a.downloadId,
            { allowAutoEnable: false, profileId: a.profileId },
          ]).finally(() => {
            settled = true;
          });
          // Avoid an unhandled rejection while the dialog poll runs.
          installPromise.catch(() => undefined);
          const clicked = await clickDialogButton(/continue/i, 8_000, () => settled);
          const modId = await installPromise;
          if (!modId || typeof modId === "object") {
            throw new AppError(
              "installation_canceled",
              "Vortex installer did not return an installed mod ID.",
            );
          }
          return {
            modId,
            profileId: a.profileId,
            dialogClicked: clicked ? (clicked.textContent?.trim() ?? "Continue") : null,
          };
        });
      }
      case "vortex_set_mod_enabled": {
        const a = parseBridgeInput(operation, input);
        const validate = (): void => {
          const current = readState(api);
          const profile = profileOrThrow(current, a.profileId, true);
          installedModOrThrow(current, String(profile["gameId"] ?? ""), a.modId);
        };
        validate();
        return jobs.enqueue(operation, async () => {
          validate();
          let result: Awaited<ReturnType<typeof control.setModsEnabled>>;
          try {
            result = await control.setModsEnabled(api, [a.modId], a.enabled, a.profileId);
          } catch {
            throw new AppError(
              "state_not_changed",
              "Vortex did not change the enabled state. Check its notifications.",
              409,
            );
          }
          if (result.failed.length > 0) {
            throw new AppError(
              "state_not_changed",
              "Vortex did not change the enabled state. Check its notifications.",
              409,
            );
          }
          return { ...a };
        });
      }
      case "vortex_deploy": {
        const a = parseBridgeInput(operation, input);
        profileOrThrow(state, a.profileId, true);
        requireEvent(api, "deploy-mods");
        return jobs.enqueue(operation, async () => {
          profileOrThrow(readState(api), a.profileId, true);
          // alandtse deployMods adds the running-game/tool guards, timeout,
          // dialog-blocked return, and LOOT-sort wait that a bare
          // deploy-mods emit cannot express; report its outcome in the
          // iheanyi result shape plus the extra timing fields.
          const deployed = await control.deployMods(api, { activeProfileId: a.profileId });
          if ("blocked" in deployed) {
            throw new AppError(
              "deploy_blocked",
              "Deploy is waiting on a Vortex dialog. Answer it in Vortex, then retry.",
              409,
            );
          }
          return {
            profileId: a.profileId,
            deployed: true,
            deployMs: deployed.deployMs,
            lootSort: deployed.lootSort,
          };
        });
      }
      case "vortex_remove_mod": {
        const a = parseBridgeInput(operation, input);
        const validate = (): string => {
          const current = readState(api);
          const profile = profileOrThrow(current, a.profileId, true);
          const gameId = String(profile["gameId"] ?? "");
          installedModOrThrow(current, gameId, a.modId);
          return gameId;
        };
        validate();
        requireEvent(api, "remove-mod");
        return jobs.enqueue(operation, async () => {
          const gameId = validate();
          await callbackEvent(api, "remove-mod", [gameId, a.modId]);
          const persistent = asRecord(readState(api)["persistent"]);
          const mods = asRecord(asRecord(persistent?.["mods"])?.[gameId]);
          if (mods?.[a.modId]) {
            throw new AppError("mod_not_removed", "Vortex did not remove the mod.", 409);
          }
          return { gameId, modId: a.modId, removed: true, affectsAllProfiles: true };
        });
      }
    }

    if (operation === "vortex_download_nxm") {
      // Hand the file to Vortex over the nxm:// protocol, then either let its
      // native API download run (premium or direct-download-enabled file) or
      // press the free-user dialog's "Download manually" button from the DOM.
      // That button opens the Nexus file page in the default browser; Nexus
      // only issues the keyed link a free account needs from that page.
      const a = parseBridgeInput(operation, input);
      quietVortexWindow(10_000);
      const url = `nxm://${a.game}/mods/${a.modId}/files/${a.fileId}`;
      try {
        type ShellApi = { openUrl?: (u: string) => Promise<unknown> };
        const shellApi = (globalThis as { window?: { api?: { shell?: ShellApi } } }).window?.api
          ?.shell;
        if (shellApi?.openUrl) {
          await shellApi.openUrl(url);
        } else {
          type ShellShim = { shell?: { openExternal: (u: string) => Promise<void> } };
          const req = (globalThis as { require?: (m: string) => ShellShim }).require;
          const el = req?.("electron");
          if (!el?.shell) {
            throw new AppError("no_shell", "Renderer shell.openExternal unavailable.", 501);
          }
          await el.shell.openExternal(url);
        }
      } catch (err) {
        releaseQuietWindow();
        throw err;
      }
      if (hasActiveNexusDownload(readState(api), a.fileId)) {
        quietVortexWindow(5_000);
        return { started: true, url, mode: "native" };
      }
      if (typeof document === "undefined") {
        releaseQuietWindow();
        throw new AppError("dialog_timeout", "Vortex did not show the Download mod dialog.", 408);
      }
      const deadline = Date.now() + 15_000;
      for (;;) {
        quietVortexWindow(30_000);
        if (hasActiveNexusDownload(readState(api), a.fileId)) {
          quietVortexWindow(5_000);
          return { started: true, url, mode: "native" };
        }
        const btn = [...document.querySelectorAll("button")].find(
          (b) => isClickableButton(b) && /download manually/i.test(b.textContent ?? ""),
        );
        if (btn) {
          btn.click();
          quietVortexWindow(30_000);
          return { started: true, url, mode: "dialog" };
        }
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      releaseQuietWindow();
      throw new AppError("dialog_timeout", "Vortex did not show the Download mod dialog.", 408);
    }

    if (operation === "vortex_dom_click") {
      // Click a renderer-DOM button by visible text (Vortex dialogs are React
      // markup in the same renderer, so the bridge can press them itself).
      const a = parseBridgeInput(operation, input);
      let pattern: RegExp;
      try {
        pattern = new RegExp(a.text, "i");
      } catch {
        throw new AppError(
          "invalid_pattern",
          "text must be a valid regular expression.",
          400,
        );
      }
      const hit = await clickDialogButton(pattern, a.timeoutMs ?? 10_000);
      if (!hit) {
        throw new AppError("dialog_timeout", `No button matching /${a.text}/ appeared.`, 408);
      }
      return { clicked: true, text: hit.textContent?.trim() };
    }

    if (operation === "vortex_window_quiet") {
      const a = parseBridgeInput(operation, input);
      if (a.release === true) {
        return { quieted: false, patched: [], released: releaseQuietWindow() };
      }
      const holdMs = a.holdMs ?? DEFAULT_QUIET_MS;
      const quieted = quietVortexWindow(holdMs);
      return {
        quieted,
        patched: quietPatch ? [...quietPatch.wrappers.keys()] : [],
        holdMs,
      };
    }

    if (operation === "vortex_download_root") {
      const st = asRecord(readState(api)["settings"]);
      const raw = st?.["downloads"] ?? st?.["downloadPath"] ?? null;
      const rootPath = typeof raw === "string" ? raw : asRecord(raw)?.["path"] ?? null;
      return { root: { path: rootPath } };
    }

    if (operation.startsWith("nexus_")) {
      const path = nexusPath(operation, input);
      const auth = await sessionAuth(api);
      const response = await upstream(path, auth);
      return projectNexus(operation, input, response);
    }
    throw new AppError("unsupported_operation", "Unsupported operation.");
  };
}

// --- HTTP surface ---------------------------------------------------------------
// Adapted from iheanyi vortex-extension/bridge.ts: same POST /rpc route,
// {operation, input} envelope, {result} / {error:{code,message}} payloads,
// 64 KiB body cap, loopback-host + no-Origin checks, constant-time token.
// Deviation: this runs on the shared MCP HTTP server, so the MCP layer's
// localhost Host/Origin validators run first; the checks below are the
// stricter iheanyi subset and still apply. The standalone bridge's 15s
// server request timeout is intentionally NOT applied: the shared server
// also serves MCP calls that legitimately run for minutes (deploy/purge).

const rpcEnvelope = z.object({
  operation: z.enum(Object.keys(bridgeSchemas) as [BridgeOperation, ...BridgeOperation[]]),
  input: z.unknown(),
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) {
      throw new AppError("body_too_large", "Request exceeded 64 KiB.", 413);
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new AppError("invalid_json", "Request must contain JSON.");
  }
}

/**
 * Handles one iheanyi-compatible `POST /rpc` request. Returns true when the
 * request was claimed (path is exactly `/rpc`); the caller owns every other
 * path. Token is the shared VORTEX_MCP_TOKEN: with no token configured the
 * bridge fails closed (401) instead of exposing mutations unauthenticated.
 */
export async function handleBridgeRpcRequest(
  req: IncomingMessage,
  res: ServerResponse,
  execute: BridgeExecutor,
  token: string | undefined,
): Promise<boolean> {
  if (req.url !== "/rpc") {
    return false;
  }
  const host = req.headers.host;
  if (!host || !/^127\.0\.0\.1:\d+$/.test(host) || req.headers.origin !== undefined) {
    sendJson(res, 403, { error: { code: "forbidden", message: "Local native clients only." } });
    return true;
  }
  if (token === undefined || !tokenMatches(req.headers.authorization, token)) {
    sendJson(res, 401, { error: { code: "unauthorized", message: "Bridge token required." } });
    return true;
  }
  if (req.method !== "POST") {
    sendJson(res, 404, { error: { code: "not_found", message: "Use POST /rpc." } });
    return true;
  }
  try {
    const body = rpcEnvelope.safeParse(await readBody(req));
    if (!body.success) {
      throw new AppError("invalid_input", "Unknown operation or invalid request.");
    }
    const parsed = parseBridgeInput(body.data.operation, body.data.input);
    const result = await execute(body.data.operation, parsed);
    sendJson(res, 200, { result });
  } catch (err) {
    sendJson(res, err instanceof AppError ? err.status : 500, { error: publicError(err) });
  }
  return true;
}
