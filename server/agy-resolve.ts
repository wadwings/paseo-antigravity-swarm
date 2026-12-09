import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { AgentPersistenceHandle } from "@getpaseo/protocol/agent-types";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const AGY_PROVIDERS = new Set(["antigravity", "antigravity-plus"]);
const FS_META_TTL_MS = 2_000;
const ROSTER_SCAN_TTL_MS = 3_000;
const AGENT_CACHE_FOUND_TTL_MS = 15_000;
const AGENT_CACHE_NON_AGY_TTL_MS = 60_000;
const AGENT_CACHE_MISS_TTL_MS = 2_000;

export interface ResolvedSwarm {
  appData: string;
  swarmId: string;
  dir: string;
  member: string | null;
}

export interface ResolvedAgentInfo {
  conversationId: string | null;
  title: string;
}

interface FileStat {
  mtime: number;
  size: number;
  ino: number;
}

interface RosterMemberEntry {
  conversation_id?: unknown;
}

interface ParsedMinimalRoster {
  members: Record<string, RosterMemberEntry>;
}

const brainPrefixes = new Map<string, { prefix: string; at: number }>();
const safeBrainPaths = new Map<string, { dev: number; ino: number; at: number }>();
const scopeCache = new Map<
  string,
  { at: number; scopes: Array<{ realm: string; actor: string; dir: string }> }
>();
const rosterLookupCache = new Map<string, { key: string; roster: ParsedMinimalRoster | null }>();
const agentResolveCache = new Map<
  string,
  { conversationId: string | null; title: string; nonAgy: boolean; at: number }
>();

let appDataCache: { key: string; at: number; dirs: string[] } = { key: "", at: 0, dirs: [] };
let swarmScanCache: { builtAt: number; dirsKey: string; list: Array<{ appData: string; id: string }> } = {
  builtAt: 0,
  dirsKey: "",
  list: [],
};

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, limit: number): void {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function safeReaddir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function statFile(filePath: string): FileStat {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

export function isAgyProvider(provider: string | null | undefined): boolean {
  return Boolean(provider && AGY_PROVIDERS.has(provider));
}

export function isQualifiedId(id: unknown): boolean {
  if (typeof id !== "string" || !id.startsWith("v1/") || id.includes("..")) return false;
  const parts = id.split("/");
  return (
    parts.length === 4 &&
    V1_REALM_RE.test(parts[1]) &&
    V1_ACTOR_RE.test(parts[2]) &&
    V1_LEAF_RE.test(parts[3])
  );
}

export function isValidId(id: unknown): boolean {
  return typeof id === "string" && (ID_RE.test(id) || isQualifiedId(id));
}

function extractIdCandidate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed) || isQualifiedId(trimmed)) return trimmed;

  const jsonBody = trimmed.startsWith("plugin:")
    ? trimmed.slice("plugin:".length)
    : trimmed.startsWith("{")
      ? trimmed
      : null;

  if (jsonBody) {
    try {
      const parsed = JSON.parse(jsonBody) as {
        sessionId?: unknown;
        conversationId?: unknown;
        data?: { sessionId?: unknown; conversationId?: unknown };
      };
      const nested =
        parsed?.data?.sessionId ??
        parsed?.data?.conversationId ??
        parsed?.sessionId ??
        parsed?.conversationId;
      if (typeof nested === "string") {
        const candidate = nested.trim();
        if (UUID_RE.test(candidate) || isQualifiedId(candidate)) {
          return candidate;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export type PersistenceLike =
  | AgentPersistenceHandle
  | {
      provider?: string | null;
      sessionId?: string | null;
      nativeHandle?: string | null;
    }
  | null
  | undefined;

/**
 * Extracts an Antigravity conversation/session ID from a Paseo persistence handle.
 * Supports both raw UUIDs and `plugin:{"version":1,"data":{"sessionId":"..."}}` handles.
 */
export function extractAgySessionId(persistence: PersistenceLike): string | null {
  if (!persistence) return null;
  return (
    extractIdCandidate(persistence.sessionId) ?? extractIdCandidate(persistence.nativeHandle)
  );
}

/**
 * Extracts an Antigravity conversation ID from a Paseo agent snapshot.
 * Returns `null` for non-Antigravity providers.
 */
export function extractAgyConversationIdFromAgent(
  agent: PaseoAgent | null | undefined,
): string | null {
  if (!agent) return null;
  const provider = agent.provider ?? agent.persistence?.provider ?? null;
  if (provider && !isAgyProvider(provider)) return null;
  if (!isAgyProvider(agent.provider) && !isAgyProvider(agent.persistence?.provider)) {
    return null;
  }
  return (
    extractAgySessionId(agent.persistence) ??
    extractIdCandidate(agent.runtimeInfo?.sessionId)
  );
}

/**
 * Resolves a Paseo agentId to its Antigravity conversationId (and optional title)
 * via `paseo.agents.ref(agentId).current()` / `.refresh()`.
 */
export async function resolveAgentInfo(
  paseo: PaseoApi,
  agentId: string,
  opts?: { forceRefresh?: boolean },
): Promise<ResolvedAgentInfo> {
  const now = Date.now();
  const handle = paseo.agents.ref(agentId);
  const current = handle.current();

  if (current && !opts?.forceRefresh) {
    const title = current.title?.trim() || "";
    const provider = current.provider ?? current.persistence?.provider ?? null;
    if (provider && !isAgyProvider(provider)) {
      lruSet(agentResolveCache, agentId, { conversationId: null, title, nonAgy: true, at: now }, 512);
      return { conversationId: null, title };
    }
    const directId = extractAgyConversationIdFromAgent(current);
    if (directId) {
      lruSet(agentResolveCache, agentId, { conversationId: directId, title, nonAgy: false, at: now }, 512);
      return { conversationId: directId, title };
    }
  }

  const cached = agentResolveCache.get(agentId);
  if (cached && !opts?.forceRefresh) {
    const age = now - cached.at;
    if (cached.conversationId && age < AGENT_CACHE_FOUND_TTL_MS) {
      return { conversationId: cached.conversationId, title: cached.title };
    }
    if (cached.nonAgy && age < AGENT_CACHE_NON_AGY_TTL_MS) {
      return { conversationId: null, title: cached.title };
    }
    if (!cached.conversationId && !cached.nonAgy && age < AGENT_CACHE_MISS_TTL_MS) {
      return { conversationId: null, title: cached.title };
    }
  }

  let agent: PaseoAgent | null = current;
  try {
    const refreshed = await handle.refresh();
    if (refreshed?.agent) {
      agent = refreshed.agent;
    }
  } catch {
    // Fall back to whatever current snapshot we had.
  }

  const title = agent?.title?.trim() || "";
  const provider = agent?.provider ?? agent?.persistence?.provider ?? null;
  const nonAgy = Boolean(provider && !isAgyProvider(provider));
  const conversationId = nonAgy ? null : extractAgyConversationIdFromAgent(agent);

  lruSet(
    agentResolveCache,
    agentId,
    { conversationId, title, nonAgy, at: Date.now() },
    512,
  );
  return { conversationId, title };
}

export async function resolveAgentConversationId(
  paseo: PaseoApi,
  agentId: string,
  opts?: { forceRefresh?: boolean },
): Promise<string | null> {
  const info = await resolveAgentInfo(paseo, agentId, opts);
  return info.conversationId;
}

function parseExplicitAppDataDir(raw: string | undefined, geminiDir: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\0,;]/.test(trimmed)) return null;
  if (isAbsolute(trimmed)) {
    const rest = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (rest.includes(":")) return null;
    return resolvePath(trimmed);
  }
  return resolvePath(homedir(), geminiDir, trimmed);
}

/**
 * Discovers Antigravity appData directories containing a `brain/` directory.
 * Checks `ANTIGRAVITY_SIDECAR_APP_DATA_DIR`, `ANTIGRAVITY_APP_DATA_DIR`,
 * `~/.gemini/antigravity-cli`, and scans `~/.gemini/<product>/brain`.
 */
export function findAppDataDirs(): string[] {
  const now = Date.now();
  const sidecarEnv = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ?? "";
  const appDataEnv = process.env.ANTIGRAVITY_APP_DATA_DIR ?? "";
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || ".gemini";
  const cacheKey = `${sidecarEnv}\0${appDataEnv}\0${geminiDir}`;

  if (appDataCache.key === cacheKey && now - appDataCache.at < FS_META_TTL_MS) {
    return appDataCache.dirs;
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (dir: string | null) => {
    if (!dir) return;
    const resolved = resolvePath(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (existsSync(join(resolved, "brain"))) {
      candidates.push(resolved);
    }
  };

  if (sidecarEnv) {
    addCandidate(parseExplicitAppDataDir(sidecarEnv, geminiDir));
  }
  if (appDataEnv) {
    addCandidate(parseExplicitAppDataDir(appDataEnv, geminiDir));
  }

  const geminiRoot = join(homedir(), geminiDir);
  addCandidate(join(geminiRoot, "antigravity-cli"));

  for (const name of safeReaddir(geminiRoot).sort()) {
    addCandidate(join(geminiRoot, name));
  }

  appDataCache = { key: cacheKey, at: now, dirs: candidates };
  return candidates;
}

/**
 * Returns the canonical realpath prefix of `<appData>/brain/` (always ending with path separator),
 * or `""` if the brain directory does not exist.
 */
export function brainPrefix(appData: string): string {
  if (!appData) return "";
  const now = Date.now();
  const hit = brainPrefixes.get(appData);
  if (hit && now - hit.at < FS_META_TTL_MS) return hit.prefix;

  try {
    const real = realpathSync(join(appData, "brain"));
    const prefix = real.endsWith(sep) ? real : real + sep;
    lruSet(brainPrefixes, appData, { prefix, at: now }, 64);
    return prefix;
  } catch {
    brainPrefixes.delete(appData);
    return "";
  }
}

/**
 * Strictly checks whether `targetPath` exists and its canonical realpath lies strictly inside
 * `<appData>/brain/`. Prevents symlink and `..` path traversal escapes.
 */
export function withinBrain(
  appData: string,
  targetPath: string | null | undefined,
  fileOnly = false,
): boolean {
  if (!appData || !targetPath || targetPath.includes("\0")) return false;
  const prefix = brainPrefix(appData);
  if (!prefix) return false;

  const cacheKey = `${prefix}\0${targetPath}`;
  let s;
  try {
    s = statSync(targetPath);
  } catch {
    safeBrainPaths.delete(cacheKey);
    return false;
  }

  const isFile = s.isFile();
  if (fileOnly && !isFile) {
    safeBrainPaths.delete(cacheKey);
    return false;
  }

  const now = Date.now();
  const hit = safeBrainPaths.get(cacheKey);
  if (hit && hit.dev === s.dev && hit.ino === s.ino && now - hit.at < FS_META_TTL_MS) {
    lruSet(safeBrainPaths, cacheKey, hit, 4096);
    return true;
  }

  try {
    const real = realpathSync(targetPath);
    if (!real.startsWith(prefix)) {
      safeBrainPaths.delete(cacheKey);
      return false;
    }
  } catch {
    safeBrainPaths.delete(cacheKey);
    return false;
  }

  lruSet(safeBrainPaths, cacheKey, { dev: s.dev, ino: s.ino, at: now }, 4096);
  return true;
}

/**
 * Validates and canonicalizes an arbitrary absolute file path, ensuring it contains no traversal
 * segments, resolves cleanly inside `<appData>/brain/`, and is a regular file.
 */
export function canonicalBrainFile(appData: string, targetPath: string): string | null {
  if (!appData || !targetPath || targetPath.length > 4096 || !isAbsolute(targetPath)) {
    return null;
  }
  if (/[%\0\\]/.test(targetPath)) return null;
  if (targetPath.split("/").some((seg) => seg === "." || seg === "..")) return null;

  const prefix = brainPrefix(appData);
  if (!prefix) return null;

  try {
    const real = realpathSync(targetPath);
    if (!real.startsWith(prefix)) return null;
    if (!statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Safely constructs a path under `<appData>/brain/<id>/...rel`.
 */
export function brainPath(appData: string, id: string, ...rel: string[]): string | null {
  if (!appData || !isValidId(id)) return null;
  const root = resolvePath(appData, "brain");
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const sub = resolvePath(root, ...id.split("/"));
  if (!sub.startsWith(rootPrefix)) return null;
  const full = resolvePath(sub, ...rel);
  return full === sub || full.startsWith(sub + sep) ? full : null;
}

export function swarmDir(appData: string, convId: string): string | null {
  return brainPath(appData, convId, ".system_generated", "swarm");
}

export function transcriptPath(appData: string, convId: string): string | null {
  return brainPath(appData, convId, ".system_generated", "logs", "transcript.jsonl");
}

export function messagesDir(appData: string, convId: string): string | null {
  return brainPath(appData, convId, ".system_generated", "messages");
}

function hasSwarmMembersFile(appData: string, id: string): boolean {
  const path = brainPath(appData, id, ".system_generated", "swarm", "members.json");
  return Boolean(path && withinBrain(appData, path, true));
}

function listQualifiedScopes(
  appData: string,
): Array<{ realm: string; actor: string; dir: string }> {
  const now = Date.now();
  const hit = scopeCache.get(appData);
  if (hit && now - hit.at < FS_META_TTL_MS) return hit.scopes;

  const v1 = join(appData, "brain", "v1");
  const scopes: Array<{ realm: string; actor: string; dir: string }> = [];
  if (withinBrain(appData, v1)) {
    for (const realm of safeReaddir(v1)) {
      const realmDir = join(v1, realm);
      if (!V1_REALM_RE.test(realm) || !withinBrain(appData, realmDir)) continue;
      for (const actor of safeReaddir(realmDir)) {
        const dir = join(realmDir, actor);
        if (!actor.includes("..") && V1_ACTOR_RE.test(actor) && withinBrain(appData, dir)) {
          scopes.push({ realm, actor, dir });
        }
      }
    }
  }

  if (scopes.length) {
    lruSet(scopeCache, appData, { at: now, scopes }, 64);
  } else {
    scopeCache.delete(appData);
  }
  return scopes;
}

function listQualifiedIds(appData: string, matchLeaf: string | null = null): string[] {
  const out: string[] = [];
  for (const { realm, actor, dir } of listQualifiedScopes(appData)) {
    for (const leaf of matchLeaf ? [matchLeaf] : safeReaddir(dir)) {
      if (V1_LEAF_RE.test(leaf)) out.push(`v1/${realm}/${actor}/${leaf}`);
    }
  }
  return out;
}

function readMinimalRoster(appData: string, id: string): ParsedMinimalRoster | null {
  const dir = swarmDir(appData, id);
  if (!dir) return null;
  const filePath = join(dir, "members.json");
  if (!withinBrain(appData, filePath, true)) {
    rosterLookupCache.delete(filePath);
    return null;
  }

  const s = statFile(filePath);
  if (s.size < 0) {
    rosterLookupCache.delete(filePath);
    return null;
  }

  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = rosterLookupCache.get(filePath);
  if (hit && hit.key === key) {
    lruSet(rosterLookupCache, filePath, hit, 256);
    return hit.roster;
  }

  let roster: ParsedMinimalRoster | null = null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as {
      members?: Record<string, RosterMemberEntry>;
    };
    if (parsed && typeof parsed === "object" && parsed.members && typeof parsed.members === "object") {
      roster = { members: parsed.members };
    }
  } catch {
    roster = null;
  }

  lruSet(rosterLookupCache, filePath, { key, roster }, 256);
  return roster;
}

function findMemberNameInRoster(
  roster: ParsedMinimalRoster | null,
  convId: string,
): string | null {
  if (!roster) return null;
  for (const [name, entry] of Object.entries(roster.members)) {
    if (entry && typeof entry === "object" && entry.conversation_id === convId) {
      return name;
    }
  }
  return null;
}

function locateOwnSwarm(
  convId: string,
  dirs: string[],
): { appData: string; id: string } | { ambiguous: true } | null {
  for (const appData of dirs) {
    if (hasSwarmMembersFile(appData, convId)) {
      return { appData, id: convId };
    }
  }
  if (!ID_RE.test(convId)) return null;

  let found: { appData: string; id: string } | null = null;
  for (const appData of dirs) {
    for (const qid of listQualifiedIds(appData, convId)) {
      if (!hasSwarmMembersFile(appData, qid)) continue;
      if (found) return { ambiguous: true };
      found = { appData, id: qid };
    }
  }
  return found;
}

function scanSwarmDirs(dirs: string[]): Array<{ appData: string; id: string }> {
  const now = Date.now();
  const dirsKey = dirs.join("\0");
  if (
    swarmScanCache.dirsKey === dirsKey &&
    now - swarmScanCache.builtAt < ROSTER_SCAN_TTL_MS
  ) {
    return swarmScanCache.list;
  }

  const seen = new Set<string>();
  const list: Array<{ appData: string; id: string }> = [];
  for (const appData of dirs) {
    const flat = safeReaddir(join(appData, "brain")).filter((id) => ID_RE.test(id));
    for (const id of [...flat, ...listQualifiedIds(appData)]) {
      if (seen.has(id)) continue;
      if (hasSwarmMembersFile(appData, id)) {
        seen.add(id);
        list.push({ appData, id });
      }
    }
  }

  swarmScanCache = { builtAt: now, dirsKey, list };
  return list;
}

/**
 * Resolves an Antigravity `conversationId` to its owning swarm, whether the conversation is
 * the coordinator (owns `.system_generated/swarm/members.json`) or a worker listed on a
 * swarm's roster.
 */
export function resolveSwarmByConversationId(
  conversationId: string,
  appDataDirs?: string[],
): ResolvedSwarm | null {
  if (!isValidId(conversationId)) return null;
  const dirs = appDataDirs ?? findAppDataDirs();
  if (dirs.length === 0) return null;

  const own = locateOwnSwarm(conversationId, dirs);
  if (own && "ambiguous" in own) return null;
  if (own) {
    const dir = swarmDir(own.appData, own.id);
    if (!dir) return null;
    const roster = readMinimalRoster(own.appData, own.id);
    const member =
      findMemberNameInRoster(roster, own.id) ??
      findMemberNameInRoster(roster, conversationId);
    return { appData: own.appData, swarmId: own.id, dir, member };
  }

  for (const { appData, id } of scanSwarmDirs(dirs)) {
    const roster = readMinimalRoster(appData, id);
    const member = findMemberNameInRoster(roster, conversationId);
    if (member) {
      const dir = swarmDir(appData, id);
      if (dir) {
        return { appData, swarmId: id, dir, member };
      }
    }
  }

  return null;
}

/**
 * Clears internal resolution caches (primarily useful in unit tests).
 */
export function resetResolveCaches(): void {
  brainPrefixes.clear();
  safeBrainPaths.clear();
  scopeCache.clear();
  rosterLookupCache.clear();
  agentResolveCache.clear();
  appDataCache = { key: "", at: 0, dirs: [] };
  swarmScanCache = { builtAt: 0, dirsKey: "", list: [] };
}
