import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import {
  type SwarmActivityKind,
  type SwarmEdge,
  type SwarmFailure,
  type SwarmFrame,
  type SwarmFrameImageOutput,
  type SwarmMember,
  type SwarmMemberStatus,
  type SwarmMessage,
  type SwarmMessagesPageOutput,
  type SwarmNarratorInfo,
  type SwarmNarratorState,
  type SwarmNarratorView,
  type SwarmPlan,
  type SwarmPlanThread,
  type SwarmRawOutput,
  type SwarmSnapshot,
  type SwarmStatusSummary,
  type SwarmSystemAttention,
  type TranscriptStep,
  type TranscriptToolCall,
} from "../shared/contracts";
import {
  brainPath,
  canonicalBrainFile,
  isValidId,
  messagesDir,
  swarmDir,
  transcriptPath,
  withinBrain,
} from "./agy-resolve";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MAIN_CHANNEL = "main";
export const ALL_CHANNELS = "*";

const ANCHOR_CHECK_BYTES = 64;
const TRANSCRIPT_TAIL_LINES = 1024;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_TAIL_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_CACHE_MAX_ENTRIES = 4096;
const TRANSCRIPT_TAIL_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const UNDELIVERED_MSG_MAX_BYTES = 512 * 1024;
const VIEW_MAX_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const MAX_POSTED_FRAMES = 24;
const MAX_REEL_FRAMES = 40;
const PINNED_TEXT_CAP = 2048;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const DEFAULT_TAIL = 200;

const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const ALL_BY_ROLE = new Set(["coordinator", "narrator", "monitor"]);
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const BRIEF_MENTION_RE = /^@([\w-]+)/;
const STALL_TAG_RE = /\[stall\]/i;
const BACKGROUND_TASK_RE = /background task with task id: (\S+)/;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SYSTEM_MSG_TAG = "\n<SYSTEM_MESSAGE>\n";
const MESSAGE_ENVELOPE_RE =
  /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)$/;
const SHOT_RE =
  /^\s*(?:[-*]\s*)?screenshot:\s*`?(\/[^\s`|]+\.(?:png|jpe?g|webp|gif))`?\s*(?:\|\s*(.+?))?\s*$/gim;
const CITATION_RE = /(?:^|[^\p{L}\p{Nd}_#/])#([1-9]\d{0,5})(?![\p{L}\p{Nd}_])/gu;
const URL_STRIP_RE = /https?:\/\/\S+/g;

const BOARD_ACTIVITY: Record<string, string> = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};

const FILE_TOOL_VERBS: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

// ---------------------------------------------------------------------------
// Internal Types
// ---------------------------------------------------------------------------

export interface FileStat {
  mtime: number;
  size: number;
  ino: number;
}

interface RawControl {
  op?: string;
  channel?: string;
  topic?: string;
  members?: string[];
  prev?: Record<string, unknown>;
  next?: Record<string, unknown>;
}

interface RawBoardMessage {
  seq?: unknown;
  agent?: unknown;
  text?: unknown;
  time?: unknown;
  channel?: unknown;
  control?: unknown;
  kind?: unknown;
}

interface RawMember {
  conversation_id?: string;
  role?: string;
  model?: string;
  applied_model?: string;
  desired_model?: string;
  desired_state?: string;
  phase?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  last_nudged_seq?: number;
  last_park_blocked_seq?: number;
  killed?: boolean;
  workspace_mode?: string;
  workspace?: string;
  channels?: string[] | null;
}

interface RawRoster {
  title: string;
  members: Record<string, RawMember>;
}

interface ChannelRecord {
  name: string;
  topic: string;
  created_by: string;
  archived: boolean;
}

interface RawToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface RawTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: RawToolCall[];
  error?: string;
}

interface LastStepInfo {
  type: string;
  status: string;
  error: string;
}

interface TranscriptSummary {
  steps: number;
  activity: string;
  activityKind: SwarmActivityKind;
  last: LastStepInfo | null;
  idle: boolean;
  background?: boolean;
  replied: boolean;
  replyAsk: string;
  mtime: number;
  bgCommands: Array<[string, string]>;
}

interface TranscriptCacheEntry {
  key: string;
  size: number;
  mtime: number;
  ino: number;
  readOffset?: number;
  anchor?: Buffer;
  headAnchor?: Buffer;
  rem?: Buffer;
  completeCount?: number;
  tailLines?: string[];
  isPartial?: boolean;
  summary: TranscriptSummary | null;
}

interface TranscriptSummaryResult {
  key: string;
  summary: TranscriptSummary | null;
}

interface BoardCacheEntry {
  size: number;
  mtime: number;
  ino: number;
  readOffset: number;
  anchor: Buffer;
  headAnchor: Buffer;
  rem: Buffer;
  completeMsgs: RawBoardMessage[];
  msgs: RawBoardMessage[];
  epoch: number;
}

interface InternalMessage {
  pub: SwarmMessage;
  control: RawControl | null;
  viaChannel: string[];
}

interface MemberPostStats {
  posts: number;
  lastPostSeq: number;
  lastPostTime: string;
  lastPostTs: number | null;
}

interface TailSummary {
  leadName: string;
  nonControlCount: number;
  firstPostTs: number | null;
  firstTeamIdx: number;
  firstBriefIdx: Map<string, number>;
  lastTeamMsgIdx: Map<string, number>;
  lastMonStallIdx: number;
  posters: Set<string>;
  channelCounts: Map<string, number>;
  monotonicSeqs: boolean;
  lastSeq: number;
}

interface DerivedBoardEntry {
  fullKey: string;
  boardEpoch: number;
  rosterKey: string;
  rosterToken: string;
  channels: ChannelRecord[];
  internalMessages: InternalMessage[];
  publicMessages: SwarmMessage[];
  posts: Map<string, MemberPostStats>;
  edges: Map<string, SwarmEdge>;
  edgeList: SwarmEdge[];
  frameMap: Map<string, SwarmFrame>;
  summary: TailSummary;
}

interface ViewJsonGood {
  json: Record<string, unknown>;
  mtime: number;
  refs: number[];
}

interface ViewJsonCacheEntry {
  key: string;
  error: string;
  good: ViewJsonGood | null;
}

interface FileReadResult extends FileStat {
  text: string | null;
  tooLarge?: boolean;
}

interface FileChunk {
  size: number;
  mtime: number;
  ino: number;
  readOffset: number;
  anchor: Buffer;
  headAnchor: Buffer;
  completeBuf: Buffer | null;
  remBuf: Buffer;
}

// ---------------------------------------------------------------------------
// Module-level caches
// ---------------------------------------------------------------------------

let nextEpoch = 0;

const fileCache = new Map<string, { key: string; text: string }>();
const boardFileCache = new Map<string, BoardCacheEntry>();
const transcriptCache = new Map<string, TranscriptCacheEntry>();
const transcriptTails = new Map<string, number>();
let transcriptTailBytes = 0;
const undeliveredMsgCache = new Map<string, { key: string; all: boolean; taskId: string }>();
const derivedBoardCache = new Map<string, DerivedBoardEntry>();
const viewJsonCache = new Map<string, ViewJsonCacheEntry>();

const NO_TRANSCRIPT: TranscriptSummaryResult = { key: "-", summary: null };

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, limit: number): V {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return val;
}

function touchCache<K, V>(map: Map<K, V>, key: K, val: V): V {
  map.delete(key);
  map.set(key, val);
  return val;
}

function safeReaddir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

export function statOf(filePath: string): FileStat {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

function parsePositiveInt(v: unknown): number {
  if (typeof v !== "string" && typeof v !== "number") return 0;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function clampNonNegInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function boardTimeMs(t: string | null | undefined): number | null {
  if (!t) return null;
  const ms = Date.parse(String(t).replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
}

function unquote(v: unknown): string {
  if (typeof v !== "string") return v == null ? "" : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s: unknown, maxLen = 96): string {
  const out = String(s || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

// ---------------------------------------------------------------------------
// Roles & Narrator helpers
// ---------------------------------------------------------------------------

function roleOf(name: string, m: RawMember | undefined): string {
  const r = typeof m?.role === "string" ? m.role : "";
  if (r && r !== "worker") return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(name);
  return match ? match[1] : r || "worker";
}

function isRoleWorker(name: string, m: RawMember | undefined): boolean {
  const r = roleOf(name, m);
  return Boolean(
    (r && r !== "worker" && r !== "coordinator") || ROLE_WORKER_RE.test(name),
  );
}

function narratorRank(name: string, m: RawMember | undefined): number {
  if (roleOf(name, m) !== "narrator") return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster: RawRoster): string | null {
  let live: { name: string; rank: number } | null = null;
  let dead: { name: string; rank: number } | null = null;
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== "object") continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    const isKilled = isMemberKilled(m);
    if (isKilled) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead)?.name || null;
}

function isMemberKilled(m: RawMember | undefined): boolean {
  if (!m) return false;
  return Boolean(m.killed || m.desired_state === "KILLED" || m.phase === "KILLED");
}

// ---------------------------------------------------------------------------
// Mentions, Citations & Channel Visibility (channels.mjs port)
// ---------------------------------------------------------------------------

function namedToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (before && NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    const cp = lowerText.codePointAt(j);
    if (cp !== undefined && !NAME_RUNE.test(String.fromCodePoint(cp))) return true;
  }
  return false;
}

function named(lowerText: string, lowerName: string): boolean {
  if (namedToken(lowerText, lowerName)) return true;
  const m = lowerName.match(/^(.+)-\d+$/);
  return m ? namedToken(lowerText, m[1]) : false;
}

export function mentionsOf(
  text: string,
  names: readonly string[],
): { mentions: string[]; all: boolean } {
  const lower = String(text || "").toLowerCase();
  return {
    mentions: names.filter((n) => named(lower, String(n).toLowerCase())),
    all: named(lower, "all"),
  };
}

export function mentions(text: string, name: string): boolean {
  const lower = String(text || "").toLowerCase();
  return named(lower, String(name || "").toLowerCase()) || named(lower, "all");
}

export function extractCitations(text: string, selfSeq = 0): number[] {
  if (!text || !text.includes("#")) return [];
  const cleaned = text.replace(URL_STRIP_RE, " ");
  const out: number[] = [];
  const seen = new Set<number>();
  CITATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CITATION_RE.exec(cleaned)) !== null) {
    const seq = Number(match[1]);
    if (Number.isSafeInteger(seq) && seq > 0 && seq !== selfSeq && !seen.has(seq)) {
      seen.add(seq);
      out.push(seq);
    }
  }
  return out;
}

export function channelOf(m: { channel?: unknown } | null | undefined): string {
  return typeof m?.channel === "string" && m.channel ? m.channel : MAIN_CHANNEL;
}

function controlOf(m: RawBoardMessage | null | undefined): RawControl | null {
  return m?.control && typeof m.control === "object" && !Array.isArray(m.control)
    ? (m.control as RawControl)
    : null;
}

export function effectiveChannels(
  role: string,
  set: readonly string[] | null | undefined,
  name: string,
): string[] {
  if (Array.isArray(set)) return set.filter((c): c is string => typeof c === "string");
  if (ALL_BY_ROLE.has(role)) return [ALL_CHANNELS];
  if ((!role || role === "worker") && ROLE_WORKER_RE.test(name)) return [ALL_CHANNELS];
  return [];
}

function touches(m: RawBoardMessage, name: string): boolean {
  const c = controlOf(m);
  return (
    Boolean(c) &&
    (c!.op === "subscribe" || c!.op === "unsubscribe") &&
    Array.isArray(c!.members) &&
    c!.members.includes(name)
  );
}

function storedSet(map: Record<string, unknown> | undefined, name: string): string[] | null {
  const v = map && typeof map === "object" ? map[name] : null;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
}

function channelsAt(
  name: string,
  current: readonly string[] | null,
  msgs: readonly RawBoardMessage[],
): Array<string[] | null> {
  let set: string[] | null = Array.isArray(current) ? [...current] : null;
  const first = msgs.find((m) => touches(m, name));
  if (first) set = storedSet(controlOf(first)?.prev, name);
  return msgs.map((m) => {
    if (touches(m, name)) set = storedSet(controlOf(m)?.next, name);
    return set;
  });
}

export function channelMentions(text: string): string[] {
  const lower = String(text || "").toLowerCase();
  const out: string[] = [];
  for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
    if (i > 0) {
      const before = [...lower.slice(Math.max(0, i - 2), i)].pop();
      if (before && NAME_RUNE.test(before)) continue;
    }
    let j = i + 2;
    while (j < lower.length) {
      const cp = lower.codePointAt(j);
      if (cp === undefined) break;
      const r = String.fromCodePoint(cp);
      if (!NAME_RUNE.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if (
      (name === MAIN_CHANNEL || (CHANNEL_NAME_RE.test(name) && !RESERVED_CHANNELS.has(name))) &&
      !out.includes(name)
    ) {
      out.push(name);
    }
  }
  return out;
}

type ActiveChannelTest = ((channel: string) => boolean) | null;

function mentionsIn(
  text: string,
  name: string,
  set: readonly string[],
  active: ActiveChannelTest,
): boolean {
  if (mentions(text, name)) return true;
  if (!active) return false;
  const all = set.includes(ALL_CHANNELS);
  return channelMentions(text).some(
    (c) => c !== MAIN_CHANNEL && (all || set.includes(c)) && active(c),
  );
}

function activeAt(
  registry: readonly ChannelRecord[],
  msgs: readonly RawBoardMessage[],
): ActiveChannelTest[] {
  const reg = new Map(registry.map((c) => [c.name, c]));
  if (!reg.size) return msgs.map(() => null);
  const created = new Map<string, number>();
  const archived = new Map<string, number>();
  for (const m of msgs) {
    const c = controlOf(m);
    if (c?.op === "create" && typeof c.channel === "string") {
      created.set(c.channel, Number(m.seq) || 0);
    }
    if (c?.op === "archive" && typeof c.channel === "string") {
      archived.set(c.channel, Number(m.seq) || 0);
    }
  }
  return msgs.map((m) => {
    const seq = Number(m.seq) || 0;
    return (c: string) => {
      const ch = reg.get(c);
      if (!ch) return false;
      const createdSeq = created.get(c);
      if (createdSeq !== undefined && seq < createdSeq) return false;
      if (ch.archived) {
        const archivedSeq = archived.get(c);
        return archivedSeq !== undefined && seq < archivedSeq;
      }
      return true;
    };
  });
}

function seesIn(
  name: string,
  set: readonly string[],
  msg: RawBoardMessage,
  active: ActiveChannelTest,
): boolean {
  const ch = channelOf(msg);
  if (ch === MAIN_CHANNEL || msg.agent === name) return true;
  if (set.includes(ALL_CHANNELS) || set.includes(ch)) return true;
  return mentionsIn(String(msg.text ?? ""), name, set, active);
}

function countsUnread(msg: RawBoardMessage): boolean {
  return !controlOf(msg);
}

function memberView(
  name: string,
  role: string,
  current: readonly string[] | null,
  msgs: readonly RawBoardMessage[],
  registry: readonly ChannelRecord[],
): { visible: boolean[]; unread: boolean[] } {
  const sets = channelsAt(name, current, msgs);
  const active = activeAt(registry, msgs);
  const visible = msgs.map((m, i) =>
    seesIn(name, effectiveChannels(role, sets[i], name), m, active[i]),
  );
  return { visible, unread: msgs.map((m, i) => visible[i] && countsUnread(m)) };
}

function channelRegistry(msgs: readonly RawBoardMessage[]): ChannelRecord[] {
  const byName = new Map<string, ChannelRecord>();
  for (const m of msgs) {
    const c = controlOf(m);
    if (!c || typeof c.channel !== "string" || !c.channel) continue;
    if (c.op === "create" && !byName.has(c.channel)) {
      byName.set(c.channel, {
        name: c.channel,
        topic: typeof c.topic === "string" ? c.topic : "",
        created_by: String(m.agent ?? ""),
        archived: false,
      });
    } else if (c.op === "archive") {
      const e = byName.get(c.channel) || {
        name: c.channel,
        topic: "",
        created_by: "",
        archived: false,
      };
      e.archived = true;
      byName.set(c.channel, e);
    }
  }
  return [...byName.values()];
}

function currentChannels(
  name: string,
  stored: readonly string[] | null | undefined,
  msgs: readonly RawBoardMessage[],
): string[] | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (touches(msgs[i], name)) return storedSet(controlOf(msgs[i])?.next, name);
  }
  return Array.isArray(stored) ? [...stored] : null;
}

function visibleUnread(
  name: string,
  role: string,
  current: readonly string[] | null,
  msgs: readonly RawBoardMessage[],
  lastRead: number,
  registry: readonly ChannelRecord[],
): number {
  const { unread } = memberView(name, role, current, msgs, registry);
  let n = 0;
  for (let i = 0; i < msgs.length; i++) {
    if (unread[i] && (Number(msgs[i].seq) || 0) > lastRead) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Incremental file I/O (board_cache.mjs port)
// ---------------------------------------------------------------------------

function readExact(fd: number, length: number, position: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function nextTailAnchor(prevAnchor: Buffer, slice: Buffer, completeLen: number): Buffer {
  if (completeLen >= ANCHOR_CHECK_BYTES) {
    return Buffer.from(slice.subarray(completeLen - ANCHOR_CHECK_BYTES, completeLen));
  }
  const keep = Buffer.concat([prevAnchor, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(Math.max(0, keep.length - ANCHOR_CHECK_BYTES)));
}

function nextHeadAnchor(prevHead: Buffer, slice: Buffer, completeLen: number): Buffer {
  if (prevHead.length >= ANCHOR_CHECK_BYTES || completeLen <= 0) return prevHead;
  const keep = Buffer.concat([prevHead, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(0, Math.min(ANCHOR_CHECK_BYTES, keep.length)));
}

function nonEmptyLines(buf: Buffer): string[] {
  const out: string[] = [];
  for (let pos = 0; pos < buf.length; ) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl < 0 ? buf.length : nl;
    if (end > pos) {
      const line = buf.toString("utf-8", pos, end);
      if (line.trim()) out.push(line);
    }
    pos = end + 1;
  }
  return out;
}

function readAppendedTail(
  filePath: string,
  hit: {
    size: number;
    ino: number;
    readOffset: number;
    anchor: Buffer;
    headAnchor: Buffer;
    rem: Buffer;
  },
): FileChunk | null {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const fs = fstatSync(fd);
    if (fs.ino !== hit.ino || fs.size < hit.size || hit.readOffset > fs.size) return null;
    if (hit.headAnchor.length > 0) {
      const head = readExact(fd, hit.headAnchor.length, 0);
      if (!head || !head.equals(hit.headAnchor)) return null;
    }
    if (hit.anchor.length > 0) {
      const tail = readExact(fd, hit.anchor.length, hit.readOffset - hit.anchor.length);
      if (!tail || !tail.equals(hit.anchor)) return null;
    }
    const slice = readExact(fd, fs.size - hit.readOffset, hit.readOffset);
    if (!slice) return null;
    if (
      hit.rem.length > 0 &&
      (slice.length < hit.rem.length || !slice.subarray(0, hit.rem.length).equals(hit.rem))
    ) {
      return null;
    }
    const lastNl = slice.lastIndexOf(0x0a);
    let readOffset = hit.readOffset;
    let anchor = hit.anchor;
    let headAnchor = hit.headAnchor;
    let completeBuf: Buffer | null = null;
    if (lastNl >= 0) {
      const completeLen = lastNl + 1;
      completeBuf = slice.subarray(0, completeLen);
      readOffset = hit.readOffset + completeLen;
      anchor = nextTailAnchor(hit.anchor, slice, completeLen);
      headAnchor = nextHeadAnchor(hit.headAnchor, slice, completeLen);
    }
    const remBuf = Buffer.from(slice.subarray(lastNl + 1));
    return {
      size: fs.size,
      mtime: fs.mtimeMs,
      ino: fs.ino,
      readOffset,
      anchor,
      headAnchor,
      completeBuf,
      remBuf,
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readFullFile(filePath: string): FileChunk | null {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const fs = fstatSync(fd);
    const buf = readExact(fd, fs.size, 0);
    if (!buf) return null;
    const lastNl = buf.lastIndexOf(0x0a);
    const readOffset = lastNl >= 0 ? lastNl + 1 : 0;
    return {
      size: fs.size,
      mtime: fs.mtimeMs,
      ino: fs.ino,
      readOffset,
      anchor: Buffer.from(buf.subarray(Math.max(0, readOffset - ANCHOR_CHECK_BYTES), readOffset)),
      headAnchor: Buffer.from(buf.subarray(0, Math.min(ANCHOR_CHECK_BYTES, readOffset))),
      completeBuf: lastNl >= 0 ? buf.subarray(0, lastNl + 1) : null,
      remBuf: Buffer.from(buf.subarray(lastNl + 1)),
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readCachedFile(filePath: string, maxBytes = Infinity): FileReadResult {
  const s = statOf(filePath);
  if (s.size < 0) {
    fileCache.delete(filePath);
    return { text: null, ...s };
  }
  if (s.size > maxBytes) {
    fileCache.delete(filePath);
    return { text: null, tooLarge: true, ...s };
  }
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) {
    touchCache(fileCache, filePath, hit);
    return { text: hit.text, ...s };
  }
  let text: string | null = null;
  try {
    text = readFileSync(filePath, "utf-8");
  } catch {
    return { text: null, ...s };
  }
  lruSet(fileCache, filePath, { key, text }, 512);
  return { text, ...s };
}

function readBrainFile(
  appData: string,
  filePath: string | null,
  maxBytes = Infinity,
): FileReadResult {
  if (!filePath || !withinBrain(appData, filePath, true)) {
    return { text: null, mtime: 0, size: -1, ino: 0 };
  }
  return readCachedFile(filePath, maxBytes);
}

function parseBoard(text: string): RawBoardMessage[] {
  const out: RawBoardMessage[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as unknown;
      if (m && typeof m === "object" && !Array.isArray(m)) {
        out.push(m as RawBoardMessage);
      }
    } catch {
      // Skip torn final line until next poll.
    }
  }
  return out;
}

function readBoardCached(
  filePath: string,
): { msgs: RawBoardMessage[]; epoch: number; mtime: number; size: number; ino: number } {
  const s = statOf(filePath);
  if (s.size < 0) {
    boardFileCache.delete(filePath);
    return { msgs: [], epoch: 0, ...s };
  }

  const hit = boardFileCache.get(filePath);
  if (hit && hit.size === s.size && hit.mtime === s.mtime && hit.ino === s.ino) {
    touchCache(boardFileCache, filePath, hit);
    return { msgs: hit.msgs, epoch: hit.epoch, ...s };
  }

  let isAppend = false;
  let chunk: FileChunk | null = null;
  if (hit && hit.readOffset > 0 && s.size >= hit.size && s.ino === hit.ino) {
    chunk = readAppendedTail(filePath, hit);
    if (chunk) isAppend = true;
  }
  if (!chunk) {
    chunk = readFullFile(filePath);
  }
  if (!chunk) {
    boardFileCache.delete(filePath);
    return { msgs: [], epoch: 0, ...s };
  }

  const added = chunk.completeBuf ? parseBoard(chunk.completeBuf.toString("utf-8")) : [];
  const base = isAppend && hit ? hit.completeMsgs : [];
  const completeMsgs = added.length ? base.concat(added) : base;
  const remMsgs = chunk.remBuf.length ? parseBoard(chunk.remBuf.toString("utf-8")) : [];
  const msgs = remMsgs.length ? completeMsgs.concat(remMsgs) : completeMsgs;
  const epoch =
    isAppend && hit && hit.msgs.length === hit.completeMsgs.length ? hit.epoch : ++nextEpoch;

  lruSet(
    boardFileCache,
    filePath,
    {
      size: chunk.size,
      mtime: chunk.mtime,
      ino: chunk.ino,
      readOffset: chunk.readOffset,
      anchor: chunk.anchor,
      headAnchor: chunk.headAnchor,
      rem: chunk.remBuf,
      completeMsgs,
      msgs,
      epoch,
    },
    256,
  );
  return { msgs, epoch, mtime: chunk.mtime, size: chunk.size, ino: chunk.ino };
}

function readBrainBoard(
  appData: string,
  filePath: string | null,
): { msgs: RawBoardMessage[]; epoch: number; mtime: number; size: number; ino: number } {
  if (!filePath || !withinBrain(appData, filePath, true)) {
    return { msgs: [], epoch: 0, mtime: 0, size: -1, ino: 0 };
  }
  return readBoardCached(filePath);
}

function parseRoster(text: string | null): RawRoster {
  if (!text) return { title: "", members: {} };
  try {
    const r = JSON.parse(text) as { title?: unknown; members?: unknown };
    if (!r || typeof r !== "object") return { title: "", members: {} };
    return {
      title: typeof r.title === "string" ? r.title : "",
      members:
        r.members && typeof r.members === "object" && !Array.isArray(r.members)
          ? (r.members as Record<string, RawMember>)
          : {},
    };
  } catch {
    return { title: "", members: {} };
  }
}

function rosterNames(roster: RawRoster): string[] {
  return Object.keys(roster.members).filter(
    (n) => Boolean(roster.members[n]) && typeof roster.members[n] === "object",
  );
}

// ---------------------------------------------------------------------------
// Transcript activity, status & failure engine
// ---------------------------------------------------------------------------

function describeToolCall(tc: RawToolCall | null | undefined): string {
  const name = tc?.name || "";
  if (!name) return "";
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc?.args && typeof tc.args === "object" ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const path = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (path) {
    const verb = FILE_TOOL_VERBS[name];
    if (verb) return `${verb} ${basename(path)}`;
  }
  if (name === "code_search" && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === "swarm" && args.action) {
    return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  }
  return name;
}

function thinkingHeading(thinking: unknown): string {
  if (typeof thinking !== "string") return "";
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : "";
}

function stopFromMessage(sender: string, content: string): { all: boolean; taskId: string } {
  return {
    all: sender === "system" && TASKS_STOPPED_RE.test(content),
    taskId: sender && content.startsWith(`Task id "${sender}" `) ? sender : "",
  };
}

function stopFromSystemStep(stepContent: string): { all: boolean; taskId: string } | null {
  let body = stepContent;
  if (body.startsWith("The following is a <SYSTEM_MESSAGE>")) {
    const tag = body.indexOf(SYSTEM_MSG_TAG);
    if (tag >= 0) body = body.slice(tag + SYSTEM_MSG_TAG.length);
  }
  const m = MESSAGE_ENVELOPE_RE.exec(body);
  return m ? stopFromMessage(m[1], m[2]) : null;
}

function turnEnded(lines: readonly string[]): boolean {
  const results: RawTranscriptStep[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step: RawTranscriptStep;
    try {
      step = JSON.parse(lines[i]) as RawTranscriptStep;
    } catch {
      return false;
    }
    if (!step || typeof step !== "object") return false;
    if (step.type === "GENERIC") {
      results.unshift(step);
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === "swarm_wait");
    return wait >= 0 && results.length >= calls.length && results[wait]?.status === "DONE";
  }
  return false;
}

function backgroundCommands(lines: readonly string[]): Array<[string, string]> {
  if (!lines.some((line) => BACKGROUND_TASK_RE.test(line))) return [];
  const running = new Map<string, string>();
  let calls: RawToolCall[] = [];
  let plannerIndex = Number.NaN;
  let results = 0;

  for (const line of lines) {
    let step: RawTranscriptStep;
    try {
      step = JSON.parse(line) as RawTranscriptStep;
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    const content = typeof step.content === "string" ? step.content : "";
    if (step.type === "PLANNER_RESPONSE") {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerIndex = typeof step.step_index === "number" ? step.step_index : Number.NaN;
      results = 0;
    } else if (step.type === "GENERIC") {
      const byIndex = Number.isInteger(step.step_index) && Number.isInteger(plannerIndex);
      const idx = byIndex ? (step.step_index as number) - plannerIndex - 1 : results;
      const call = calls[idx];
      results++;
      if (
        call?.name === "manage_task" &&
        step.status === "DONE" &&
        unquote(call.args?.Action) === "kill"
      ) {
        const killed = unquote(call.args?.TaskId);
        for (const id of running.keys()) {
          if (id === killed || id.endsWith(`/${killed}`)) running.delete(id);
        }
      }
      const id = step.status === "RUNNING" ? BACKGROUND_TASK_RE.exec(content)?.[1] : "";
      if (id && call?.name === "run_command" && unquote(call.args?.IsDaemon) !== "true") {
        running.set(id, describeToolCall(call));
      }
    } else if (step.type === "SYSTEM_MESSAGE") {
      const stop = stopFromSystemStep(content);
      if (stop?.all) running.clear();
      if (stop?.taskId) running.delete(stop.taskId);
    }
  }
  return [...running.entries()];
}

function finalReply(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step: RawTranscriptStep;
    try {
      step = JSON.parse(lines[i]) as RawTranscriptStep;
    } catch {
      return null;
    }
    if (!step || typeof step !== "object") return null;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return step.type === "PLANNER_RESPONSE" && calls.length === 0
      ? String(step.content || "")
      : null;
  }
  return null;
}

function replyQuestion(text: string): string {
  const plain = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[ \t]*<details\b[\s\S]*?<\/details>/gim, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, " ")
    .replace(/^[ \t]*#{1,6}\s+.*$/gm, " ")
    .replace(/`([^`\n]*)`/g, (_, s: string) => s.replace(/\?/g, ""))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, " ")
    .replace(/(^|[\s(])'([^'\n]*)'(?=[\s.,;:!?)]|$)/g, (_, pre: string, s: string) => {
      return `${pre}'${s.replace(/\?/g, "")}'`;
    })
    .replace(/\*\*|__/g, "");
  const qs = plain
    .split(/\n+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s*-]+/, "").trim())
    .filter((x) => /\?$/.test(x) && x.length > 3);
  return qs.length ? oneLine(qs[qs.length - 1], 200) : "";
}

function summarizeLines(
  lines: readonly string[],
  totalLines: number,
  mtime: number,
  isPartial = false,
): TranscriptSummary | null {
  let steps = totalLines;
  let activity = "";
  let activityKind: SwarmActivityKind = "";
  let last: LastStepInfo | null = null;
  let bounded = !isPartial;

  for (let i = lines.length - 1; i >= 0; i--) {
    let step: RawTranscriptStep;
    try {
      step = JSON.parse(lines[i]) as RawTranscriptStep;
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    if (!last && typeof step.step_index === "number" && Number.isFinite(step.step_index) && step.step_index >= 0) {
      steps = Math.max(steps, Math.floor(step.step_index) + 1 + (lines.length - 1 - i));
    }
    if (!last) {
      last = {
        type: String(step.type || ""),
        status: String(step.status || ""),
        error: typeof step.error === "string" ? oneLine(step.error, 240) : "",
      };
    }
    if (step.type === "USER_INPUT") {
      bounded = true;
      break;
    }
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc?.name === "swarm_wait")) {
      bounded = true;
      break;
    }
    const labeled = calls.filter((tc) => Boolean(describeToolCall(tc))).pop();
    const label = labeled ? describeToolCall(labeled) : "";
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = "tool";
    } else if (heading) {
      activity = heading;
      activityKind = "thinking";
    } else {
      continue;
    }
    bounded = true;
    break;
  }

  if (!bounded) return null;
  const ended = turnEnded(lines);
  const reply = finalReply(lines);
  const replied = reply !== null;
  const replyAsk = replied ? replyQuestion(reply) : "";
  const bgCommands = ended && !replyAsk ? backgroundCommands(lines) : [];
  return {
    steps,
    activity,
    activityKind,
    last,
    idle: ended,
    replied,
    replyAsk,
    mtime,
    bgCommands,
  };
}

function inferStepCountFromTail(
  lines: readonly string[],
): { ok: true; count: number } | { ok: false; missingIndex: boolean } {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step: RawTranscriptStep;
    try {
      step = JSON.parse(lines[i]) as RawTranscriptStep;
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    if (typeof step.step_index !== "number" || !Number.isFinite(step.step_index) || step.step_index < 0) {
      return { ok: false, missingIndex: true };
    }
    const inferred = Math.floor(step.step_index) + 1 + (lines.length - 1 - i);
    if (inferred < lines.length) return { ok: false, missingIndex: true };
    return { ok: true, count: inferred };
  }
  return { ok: false, missingIndex: false };
}

function readTranscriptTailFromEOF(filePath: string): TranscriptCacheEntry | null {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const fs = fstatSync(fd);
    if (fs.size <= TRANSCRIPT_TAIL_BYTES) return null;
    for (
      let windowBytes = TRANSCRIPT_TAIL_BYTES;
      windowBytes < fs.size && windowBytes <= TRANSCRIPT_MAX_TAIL_BYTES;
      windowBytes *= 2
    ) {
      const startPos = fs.size - windowBytes;
      const buf = readExact(fd, windowBytes, startPos);
      if (!buf) return null;
      const firstNl = buf.indexOf(0x0a);
      if (firstNl < 0) continue;
      const tailBuf = buf.subarray(firstNl + 1);
      const lastNl = tailBuf.lastIndexOf(0x0a);
      if (lastNl < 0) continue;
      const completeBuf = tailBuf.subarray(0, lastNl + 1);
      const remBuf = tailBuf.subarray(lastNl + 1);
      const completeLines = nonEmptyLines(completeBuf);
      if (!completeLines.length) continue;
      const rem = remBuf.toString("utf-8");
      const hasRem = Boolean(rem.trim());
      const workLines = hasRem ? completeLines.concat([rem]) : completeLines;
      const inferred = inferStepCountFromTail(workLines);
      if (!inferred.ok) {
        if (inferred.missingIndex) return null;
        continue;
      }
      const totalLines = inferred.count;
      const completeCount = totalLines - (hasRem ? 1 : 0);
      const summary = summarizeLines(workLines, totalLines, fs.mtimeMs, true);
      if (!summary) continue;

      const readOffset = startPos + firstNl + 1 + lastNl + 1;
      const inBufEnd = firstNl + 1 + lastNl + 1;
      const anchor =
        inBufEnd >= ANCHOR_CHECK_BYTES
          ? Buffer.from(buf.subarray(inBufEnd - ANCHOR_CHECK_BYTES, inBufEnd))
          : readExact(
              fd,
              Math.min(ANCHOR_CHECK_BYTES, readOffset),
              Math.max(0, readOffset - ANCHOR_CHECK_BYTES),
            );
      const headAnchor = readExact(fd, Math.min(ANCHOR_CHECK_BYTES, readOffset), 0);
      if (!anchor || !headAnchor) return null;
      return {
        key: `${fs.mtimeMs}:${fs.size}:${fs.ino}`,
        size: fs.size,
        mtime: fs.mtimeMs,
        ino: fs.ino,
        readOffset,
        anchor,
        headAnchor,
        rem: Buffer.from(remBuf),
        completeCount,
        tailLines: completeLines.slice(-TRANSCRIPT_TAIL_LINES),
        isPartial: true,
        summary,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function slimOf(entry: TranscriptCacheEntry): TranscriptCacheEntry {
  return {
    key: entry.key,
    size: entry.size,
    mtime: entry.mtime,
    ino: entry.ino,
    summary: entry.summary,
  };
}

function tailBytesOf(lines: readonly string[] | undefined): number {
  return lines ? lines.reduce((n, s) => n + s.length * 2, 0) : 0;
}

function dropTail(filePath: string, demote = false): TranscriptCacheEntry | null {
  const bytes = transcriptTails.get(filePath) || 0;
  if (bytes) {
    transcriptTailBytes -= bytes;
    transcriptTails.delete(filePath);
  }
  if (!demote) return null;
  const cur = transcriptCache.get(filePath);
  if (!cur) return null;
  const slim = slimOf(cur);
  transcriptCache.set(filePath, slim);
  return slim;
}

function putTranscriptCache(
  filePath: string,
  entry: TranscriptCacheEntry,
  retainTail: boolean,
  maxTailBytes: number,
): TranscriptCacheEntry {
  dropTail(filePath);
  const bytes = retainTail ? tailBytesOf(entry.tailLines) : 0;
  const stored = bytes > 0 && bytes <= maxTailBytes ? entry : slimOf(entry);
  if (stored === entry) {
    transcriptTailBytes += bytes;
    transcriptTails.set(filePath, bytes);
  }
  touchCache(transcriptCache, filePath, stored);
  while (transcriptCache.size > TRANSCRIPT_CACHE_MAX_ENTRIES) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest === undefined) break;
    dropTail(oldest);
    transcriptCache.delete(oldest);
  }
  while (transcriptTailBytes > maxTailBytes && transcriptTails.size > 0) {
    const oldest = transcriptTails.keys().next().value;
    if (oldest === undefined || (oldest === filePath && transcriptTails.size === 1)) break;
    dropTail(oldest, true);
  }
  return stored;
}

function applyTranscriptAppend(
  hit: TranscriptCacheEntry,
  app: FileChunk,
): TranscriptCacheEntry | null {
  let completeCount = hit.completeCount ?? 0;
  let tailLines = hit.tailLines ?? [];
  let isPartial = Boolean(hit.isPartial);
  if (app.completeBuf) {
    const added = nonEmptyLines(app.completeBuf);
    if (added.length) {
      completeCount += added.length;
      tailLines = tailLines.concat(added);
      if (tailLines.length > TRANSCRIPT_TAIL_LINES) {
        tailLines = tailLines.slice(-TRANSCRIPT_TAIL_LINES);
        isPartial = true;
      }
    }
  }
  const remText = app.remBuf.toString("utf-8");
  const hasRem = Boolean(remText.trim());
  const workLines = hasRem ? tailLines.concat([remText]) : tailLines;
  const summary = summarizeLines(workLines, completeCount + (hasRem ? 1 : 0), app.mtime, isPartial);
  if (!summary) return null;
  return {
    key: `${app.mtime}:${app.size}:${app.ino}`,
    size: app.size,
    mtime: app.mtime,
    ino: app.ino,
    readOffset: app.readOffset,
    anchor: app.anchor,
    headAnchor: app.headAnchor,
    rem: app.remBuf,
    completeCount,
    tailLines,
    isPartial,
    summary,
  };
}

function readTranscriptCached(
  filePath: string,
  opts: { retainTail?: boolean; maxTailBytes?: number } = {},
): TranscriptSummaryResult {
  const retainTail = opts.retainTail ?? true;
  const maxTailBytes = opts.maxTailBytes ?? TRANSCRIPT_TAIL_CACHE_MAX_BYTES;
  const budget =
    Number.isFinite(maxTailBytes) && maxTailBytes >= 0
      ? maxTailBytes
      : TRANSCRIPT_TAIL_CACHE_MAX_BYTES;
  const store = (entry: TranscriptCacheEntry) =>
    putTranscriptCache(filePath, entry, retainTail, budget);

  const s = statOf(filePath);
  if (s.size < 0) {
    dropTail(filePath);
    transcriptCache.delete(filePath);
    return NO_TRANSCRIPT;
  }

  const hit = transcriptCache.get(filePath);
  if (hit && hit.size === s.size && hit.mtime === s.mtime && hit.ino === s.ino) {
    touchCache(transcriptCache, filePath, hit);
    if (!retainTail && transcriptTails.has(filePath)) {
      return dropTail(filePath, true) ?? hit;
    }
    return hit;
  }

  const hasTailAnchor =
    hit &&
    typeof hit.readOffset === "number" &&
    hit.readOffset > 0 &&
    hit.anchor !== undefined &&
    hit.headAnchor !== undefined &&
    hit.rem !== undefined;

  if (
    hasTailAnchor &&
    s.size >= hit.size &&
    s.ino === hit.ino &&
    s.size - hit.readOffset! <= TRANSCRIPT_TAIL_BYTES
  ) {
    const delta = readAppendedTail(filePath, {
      size: hit.size,
      ino: hit.ino,
      readOffset: hit.readOffset!,
      anchor: hit.anchor!,
      headAnchor: hit.headAnchor!,
      rem: hit.rem!,
    });
    if (delta) {
      const updated = applyTranscriptAppend(hit, delta);
      if (updated) return store(updated);
    }
  }

  if (s.size > TRANSCRIPT_TAIL_BYTES) {
    const tailed = readTranscriptTailFromEOF(filePath);
    if (tailed) return store(tailed);
  }

  if (
    hasTailAnchor &&
    s.size >= hit.size &&
    s.ino === hit.ino &&
    s.size - hit.readOffset! > TRANSCRIPT_TAIL_BYTES
  ) {
    const delta = readAppendedTail(filePath, {
      size: hit.size,
      ino: hit.ino,
      readOffset: hit.readOffset!,
      anchor: hit.anchor!,
      headAnchor: hit.headAnchor!,
      rem: hit.rem!,
    });
    if (delta) {
      const updated = applyTranscriptAppend(hit, delta);
      if (updated) return store(updated);
    }
  }

  const full = readFullFile(filePath);
  if (!full) {
    dropTail(filePath);
    transcriptCache.delete(filePath);
    return NO_TRANSCRIPT;
  }

  const completeLines = full.completeBuf ? nonEmptyLines(full.completeBuf) : [];
  const remText = full.remBuf.toString("utf-8");
  const allLines = remText.trim() ? completeLines.concat([remText]) : completeLines;
  const summary = summarizeLines(allLines, allLines.length, full.mtime, false);
  const isPartial = completeLines.length > TRANSCRIPT_TAIL_LINES;
  const tailLines = isPartial ? completeLines.slice(-TRANSCRIPT_TAIL_LINES) : completeLines;

  return store({
    key: `${full.mtime}:${full.size}:${full.ino}`,
    size: full.size,
    mtime: full.mtime,
    ino: full.ino,
    readOffset: full.readOffset,
    anchor: full.anchor,
    headAnchor: full.headAnchor,
    rem: full.remBuf,
    completeCount: completeLines.length,
    tailLines,
    isPartial,
    summary,
  });
}

function readUndeliveredStop(
  appData: string,
  filePath: string,
): { all: boolean; taskId: string } | null {
  if (!withinBrain(appData, filePath, true)) {
    undeliveredMsgCache.delete(filePath);
    return null;
  }
  const s = statOf(filePath);
  if (s.size < 0 || s.size > UNDELIVERED_MSG_MAX_BYTES) {
    undeliveredMsgCache.delete(filePath);
    return null;
  }
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = undeliveredMsgCache.get(filePath);
  if (hit && hit.key === key) {
    lruSet(undeliveredMsgCache, filePath, hit, 512);
    return hit;
  }
  let msg: { sender?: unknown; content?: unknown } | null = null;
  try {
    msg = JSON.parse(readFileSync(filePath, "utf-8")) as { sender?: unknown; content?: unknown };
  } catch {
    undeliveredMsgCache.delete(filePath);
    return null;
  }
  if (!msg || typeof msg !== "object") {
    undeliveredMsgCache.delete(filePath);
    return null;
  }
  const sender = typeof msg.sender === "string" ? msg.sender : "";
  const content = typeof msg.content === "string" ? msg.content : "";
  const entry = { key, ...stopFromMessage(sender, content) };
  lruSet(undeliveredMsgCache, filePath, entry, 512);
  return entry;
}

function activeBackgroundCommands(
  appData: string,
  convId: string,
  commands: Array<[string, string]>,
): Array<[string, string]> {
  const dir = messagesDir(appData, convId);
  const undelivered = dir && join(dir, "undelivered");
  if (!undelivered || !withinBrain(appData, undelivered)) return commands;
  const ids = safeReaddir(undelivered);
  if (!ids.length) return commands;

  const active = new Set(commands.map(([taskId]) => taskId));
  for (const id of ids) {
    if (!id || id.startsWith(".") || id.includes("/") || id.includes("\\")) continue;
    const stop = readUndeliveredStop(appData, join(dir, `${id}.json`));
    if (!stop) continue;
    if (stop.all) return [];
    if (stop.taskId && active.delete(stop.taskId) && !active.size) return [];
  }
  return active.size === commands.length
    ? commands
    : commands.filter(([taskId]) => active.has(taskId));
}

function summarizeTranscript(
  appData: string,
  convId: string | undefined,
  opts: { retainTail?: boolean } = {},
): TranscriptSummaryResult {
  if (!convId || !isValidId(convId)) return NO_TRANSCRIPT;
  const filePath = transcriptPath(appData, convId);
  if (!filePath || !withinBrain(appData, filePath, true)) return NO_TRANSCRIPT;

  const tr = readTranscriptCached(filePath, opts);
  const s = tr.summary;
  if (!s?.bgCommands.length) return tr;

  const commands = activeBackgroundCommands(appData, convId, s.bgCommands);
  if (!commands.length) return { ...tr, key: `${tr.key}:bg:` };
  const activity = commands[commands.length - 1][1];
  const bgKey = commands.map(([id]) => id).join(",");
  return {
    key: `${tr.key}:bg:${bgKey}`,
    summary: { ...s, idle: false, background: true, activity, activityKind: "tool" },
  };
}

function statusOf(m: RawMember, tr: TranscriptSummary | null): SwarmMemberStatus {
  if (isMemberKilled(m)) return "killed";
  if (typeof tr?.idle === "boolean") return tr.idle ? "waiting" : "working";
  if (m.wake_mode === "mentions" || m.wake_mode === "anything") return "waiting";
  return "working";
}

function stepFailure(tr: TranscriptSummary | null, now: number): SwarmFailure | null {
  const last = tr?.last;
  if (!last) return null;
  const modelError = last.type === "ERROR_MESSAGE";
  const settledToolError = last.status === "ERROR" && now - (tr?.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelError && !settledToolError) return null;
  const text = last.error || (modelError ? "model error" : "step failed");
  return { kind: QUOTA_RE.test(text) ? "quota" : "error", text };
}

function computeSystemAttention(
  members: readonly SwarmMember[],
  transcripts: ReadonlyMap<string, TranscriptSummaryResult>,
  now: number,
): SwarmSystemAttention[] {
  const out: SwarmSystemAttention[] = [];
  for (const m of members) {
    if (m.status === "killed" || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      out.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversationId: m.conversationId,
        text: `${m.name}: last step failed (${m.failure.kind === "quota" ? "quota" : "error"})`,
        detail: m.failure.text,
      });
    } else if (
      m.status === "working" &&
      !transcripts.get(m.name)?.summary?.background &&
      m.transcriptMtime > 0 &&
      now - m.transcriptMtime > STUCK_MS
    ) {
      out.push({
        id: `sys-${m.name}-stuck`,
        kind: "stuck",
        member: m.name,
        conversationId: m.conversationId,
        text: `${m.name}: no progress, and not waiting on the board`,
        detail: "",
        since: m.transcriptMtime,
      });
    }
  }
  return out;
}

function narratorStateOf(m: SwarmMember | null): SwarmNarratorState {
  if (!m) return "absent";
  if (m.status === "killed") return "killed";
  if (m.failure) return "paused";
  return m.status === "waiting" ? "waiting" : "working";
}

// ---------------------------------------------------------------------------
// Derived board state, edges, frames, pins & pagination
// ---------------------------------------------------------------------------

type ChannelAddresseesFn = (
  idx: number,
  text: string,
) => { channels: string[]; members: string[] } | null;

function createChannelAddressees(
  roster: RawRoster,
  names: readonly string[],
  msgs: readonly RawBoardMessage[],
  channels: readonly ChannelRecord[],
): ChannelAddresseesFn | null {
  if (!channels.length || !msgs.some((m) => String(m.text ?? "").includes("@#"))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map<string, string[][]>(
    names.map((n) => {
      const m = roster.members[n];
      const role = typeof m?.role === "string" ? m.role : "";
      const cur = currentChannels(n, Array.isArray(m?.channels) ? m.channels : null, msgs);
      return [n, channelsAt(n, cur, msgs).map((set) => effectiveChannels(role, set, n))];
    }),
  );
  return (i: number, text: string) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN_CHANNEL && Boolean(active[i]?.(c)));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)?.[i] ?? [];
      return set.includes(ALL_CHANNELS) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

function processMessageSlice(
  roster: RawRoster,
  names: readonly string[],
  msgs: readonly RawBoardMessage[],
  startIdx: number,
  byChannel: ChannelAddresseesFn | null,
  posts: Map<string, MemberPostStats>,
  edges: Map<string, SwarmEdge>,
): InternalMessage[] {
  const out: InternalMessage[] = [];
  for (let i = startIdx; i < msgs.length; i++) {
    const m = msgs[i];
    const seq = Math.floor(Number(m.seq) || 0);
    const agent = String(m.agent ?? "");
    const text = String(m.text ?? "");
    const time = typeof m.time === "string" ? m.time : "";
    const timeMs = boardTimeMs(time);
    const channel = channelOf(m);
    const control = controlOf(m);
    const kind = typeof m.kind === "string" && m.kind ? m.kind : undefined;

    if (control) {
      const pub: SwarmMessage = {
        seq,
        agent,
        text,
        time,
        timeMs,
        mentions: [],
        all: false,
        ...(channel !== MAIN_CHANNEL ? { channel } : {}),
        channelMentions: [],
        citations: [],
        ...(kind ? { kind } : {}),
      };
      out.push({ pub, control, viaChannel: [] });
      continue;
    }

    const { mentions: msgMentions, all } = mentionsOf(text, names);
    const ch = byChannel ? byChannel(i, text) : null;
    const viaChannel = ch
      ? ch.members.filter((n) => n !== agent && !msgMentions.includes(n))
      : [];
    const citations = extractCitations(text, seq);

    const prevPost = posts.get(agent) || {
      posts: 0,
      lastPostSeq: 0,
      lastPostTime: "",
      lastPostTs: null,
    };
    posts.set(agent, {
      posts: prevPost.posts + 1,
      lastPostSeq: Math.max(0, seq),
      lastPostTime: time,
      lastPostTs: timeMs,
    });

    if (!isRoleWorker(agent, roster.members[agent])) {
      const direct = new Set([...msgMentions, ...viaChannel]);
      const targets = new Set(all ? names : msgMentions);
      for (const n of direct) targets.add(n);
      targets.delete(agent);
      for (const to of targets) {
        if (isRoleWorker(to, roster.members[to])) continue;
        const key = `${agent}\0${to}`;
        const e = edges.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
        e.count++;
        if (direct.has(to)) e.direct++;
        else e.viaAll++;
        edges.set(key, e);
      }
    }

    const pub: SwarmMessage = {
      seq,
      agent,
      text,
      time,
      timeMs,
      mentions: msgMentions,
      all,
      ...(channel !== MAIN_CHANNEL ? { channel } : {}),
      channelMentions: ch?.channels ?? [],
      citations,
      ...(kind ? { kind } : {}),
    };
    out.push({ pub, control: null, viaChannel });
  }
  return out;
}

function appendPostedFrames(
  out: Map<string, SwarmFrame>,
  roster: RawRoster,
  msgs: readonly RawBoardMessage[],
): void {
  for (const m of msgs) {
    const agent = String(m.agent ?? "");
    const who = roster.members[agent];
    if (!who || roleOf(agent, who) === "coordinator" || isRoleWorker(agent, who)) continue;
    const time = typeof m.time === "string" ? m.time : "";
    const timeMs = boardTimeMs(time);
    const seq = Math.floor(Number(m.seq) || 0);
    SHOT_RE.lastIndex = 0;
    for (const g of String(m.text ?? "").matchAll(SHOT_RE)) {
      const framePath = g[1];
      const caption = String(g[2] || "").trim().slice(0, 120);
      out.delete(framePath);
      out.set(framePath, {
        seq,
        agent,
        path: framePath,
        caption,
        time,
        timeMs,
      });
    }
  }
}

function createTailSummary(leadName: string): TailSummary {
  return {
    leadName,
    nonControlCount: 0,
    firstPostTs: null,
    firstTeamIdx: -1,
    firstBriefIdx: new Map(),
    lastTeamMsgIdx: new Map(),
    lastMonStallIdx: -1,
    posters: new Set(),
    channelCounts: new Map(),
    monotonicSeqs: true,
    lastSeq: -Infinity,
  };
}

function cloneTailSummary(prev: TailSummary): TailSummary {
  return {
    ...prev,
    firstBriefIdx: new Map(prev.firstBriefIdx),
    lastTeamMsgIdx: new Map(prev.lastTeamMsgIdx),
    posters: new Set(prev.posters),
    channelCounts: new Map(prev.channelCounts),
  };
}

function updateTailSummary(
  summary: TailSummary,
  messages: readonly InternalMessage[],
  startIdx: number,
  roster: RawRoster,
): TailSummary {
  for (let i = startIdx; i < messages.length; i++) {
    const item = messages[i];
    const m = item.pub;
    if (m.seq <= summary.lastSeq) summary.monotonicSeqs = false;
    summary.lastSeq = m.seq;
    if (m.agent) summary.posters.add(m.agent);
    const ch = m.channel || MAIN_CHANNEL;
    summary.channelCounts.set(ch, (summary.channelCounts.get(ch) || 0) + 1);
    if (item.control) continue;
    summary.nonControlCount++;
    if (summary.firstPostTs === null && m.timeMs !== null) summary.firstPostTs = m.timeMs;
    const member = roster.members[m.agent];
    if (roleOf(m.agent, member) === "monitor" && STALL_TAG_RE.test(m.text)) {
      summary.lastMonStallIdx = i;
    }
    if (isRoleWorker(m.agent, member)) continue;
    if (summary.firstTeamIdx < 0) summary.firstTeamIdx = i;
    summary.lastTeamMsgIdx.set(m.agent, i);
    if (m.agent === summary.leadName) {
      const bm = BRIEF_MENTION_RE.exec(m.text);
      if (bm && !summary.firstBriefIdx.has(bm[1])) summary.firstBriefIdx.set(bm[1], i);
    }
  }
  return summary;
}

function computeDerivedBoard(
  cacheId: string,
  boardKey: string,
  boardEpoch: number,
  roster: RawRoster,
  names: readonly string[],
  msgs: readonly RawBoardMessage[],
): DerivedBoardEntry {
  const rosterKey = names
    .map((n) => {
      const m = roster.members[n];
      return `${n}\x1f${roleOf(n, m)}\x1f${isRoleWorker(n, m) ? 1 : 0}\x1f${
        Array.isArray(m?.channels) ? JSON.stringify(m.channels) : ""
      }`;
    })
    .join("\x1e");
  const fullKey = `${boardKey}\0${boardEpoch}\0${rosterKey}`;
  const prev = derivedBoardCache.get(cacheId);
  if (prev && prev.fullKey === fullKey && prev.internalMessages.length === msgs.length) {
    return touchCache(derivedBoardCache, cacheId, prev);
  }

  const sameShape = prev && prev.boardEpoch === boardEpoch && prev.rosterKey === rosterKey;
  const tail =
    sameShape && !prev.channels.length && msgs.length > prev.internalMessages.length
      ? msgs.slice(prev.internalMessages.length)
      : null;

  let channels: ChannelRecord[];
  let posts: Map<string, MemberPostStats>;
  let edges: Map<string, SwarmEdge>;
  let internalMessages: InternalMessage[];
  let publicMessages: SwarmMessage[];
  let frameMap: Map<string, SwarmFrame>;
  let summary: TailSummary;

  if (
    prev &&
    tail &&
    tail.every(
      (m) => channelOf(m) === MAIN_CHANNEL && !controlOf(m) && !String(m.text ?? "").includes("@#"),
    )
  ) {
    channels = prev.channels;
    posts = new Map(prev.posts);
    edges = new Map();
    for (const [k, e] of prev.edges) edges.set(k, { ...e });
    const appended = processMessageSlice(
      roster,
      names,
      msgs,
      prev.internalMessages.length,
      null,
      posts,
      edges,
    );
    internalMessages = prev.internalMessages.concat(appended);
    publicMessages = prev.publicMessages.concat(appended.map((x) => x.pub));
    frameMap = new Map(prev.frameMap);
    appendPostedFrames(frameMap, roster, tail);
    summary = updateTailSummary(
      cloneTailSummary(prev.summary),
      internalMessages,
      prev.internalMessages.length,
      roster,
    );
  } else {
    posts = new Map();
    edges = new Map();
    channels = channelRegistry(msgs);
    const byChannel = createChannelAddressees(roster, names, msgs, channels);
    internalMessages = processMessageSlice(roster, names, msgs, 0, byChannel, posts, edges);
    publicMessages = internalMessages.map((x) => x.pub);
    frameMap = new Map();
    appendPostedFrames(frameMap, roster, msgs);
    const leadName =
      names.find((n) => roleOf(n, roster.members[n]) === "coordinator") || "coordinator";
    summary = updateTailSummary(createTailSummary(leadName), internalMessages, 0, roster);
  }

  const rosterToken = sameShape && prev
    ? prev.rosterToken
    : `${boardEpoch}:${createHash("sha256").update(rosterKey).digest("hex").slice(0, 32)}`;

  const entry: DerivedBoardEntry = {
    fullKey,
    boardEpoch,
    rosterKey,
    rosterToken,
    channels,
    internalMessages,
    publicMessages,
    posts,
    edges,
    edgeList: [...edges.values()],
    frameMap,
    summary,
  };
  return lruSet(derivedBoardCache, cacheId, entry, 64);
}

function lowerBoundSeq(messages: readonly SwarmMessage[], targetSeq: number): number {
  let lo = 0;
  let hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid].seq < targetSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findSeqIndex(
  messages: readonly SwarmMessage[],
  monotonic: boolean,
  targetSeq: number,
): number {
  if (!messages.length || targetSeq <= 0) return -1;
  if (monotonic) {
    const idx = lowerBoundSeq(messages, targetSeq);
    return messages[idx]?.seq === targetSeq ? idx : -1;
  }
  return messages.findIndex((m) => m.seq === targetSeq);
}

function narratorRefSeqs(attention: unknown): number[] {
  if (!Array.isArray(attention) || !attention.length) return [];
  const seqs = new Set<number>();
  for (const item of attention) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { refs?: unknown; actions?: unknown };
    if (Array.isArray(obj.refs)) {
      for (const r of obj.refs) {
        if (r && typeof r === "object" && "seq" in r) {
          const refSeq = parsePositiveInt((r as { seq?: unknown }).seq);
          if (refSeq > 0) seqs.add(refSeq);
        }
      }
    }
    if (Array.isArray(obj.actions)) {
      for (const act of obj.actions) {
        if (act && typeof act === "object") {
          const a = act as { type?: unknown; target?: unknown };
          if (a.type === "board_post") {
            const target = parsePositiveInt(a.target);
            if (target > 0) seqs.add(target);
          }
        }
      }
    }
  }
  return [...seqs].sort((a, b) => a - b);
}

function pinActiveWakeups(
  all: readonly InternalMessage[],
  summary: TailSummary,
  members: readonly SwarmMember[],
  rawRoster: RawRoster,
  addIdx: (idx: number) => void,
): void {
  const roleByName = new Map(members.map((m) => [m.name, Boolean(m.roleWorker || m.narrator)]));
  const isHiveRole = (n: string) => Boolean(roleByName.get(n)) || ROLE_WORKER_RE.test(n);
  const hiveKey = (n: string) => (n === summary.leadName ? "coordinator" : n);

  const pending = new Map<string, number>();
  for (const m of members) {
    if (m.status !== "working" || isHiveRole(m.name)) continue;
    const lpIdx = summary.lastTeamMsgIdx.get(m.name) ?? -1;
    const rawWaitSince = Number(rawRoster.members[m.name]?.wait_since) || 0;
    const wakeFrom = Math.max(0, rawWaitSince, lpIdx >= 0 ? all[lpIdx].pub.seq : 0);
    const key = hiveKey(m.name);
    const prev = pending.get(key);
    pending.set(key, prev !== undefined ? Math.min(prev, wakeFrom) : wakeFrom);
  }
  if (!pending.size) return;

  let minWake = Math.min(...pending.values());
  const claim = (key: string, seq: number, from: string, idx: number) => {
    const wakeFrom = pending.get(key);
    if (wakeFrom === undefined || key === from || seq <= wakeFrom) return;
    addIdx(idx);
    pending.delete(key);
    if (wakeFrom === minWake && pending.size) minWake = Math.min(...pending.values());
  };

  for (let i = all.length - 1; i >= 0 && pending.size; i--) {
    const item = all[i];
    const q = item.pub;
    if (summary.monotonicSeqs && q.seq <= minWake) break;
    if (item.control || q.seq <= minWake) continue;
    const from = hiveKey(q.agent);
    if (q.all && !isHiveRole(q.agent)) {
      for (const key of [...pending.keys()]) claim(key, q.seq, from, i);
      continue;
    }
    for (const t of q.mentions) claim(hiveKey(t), q.seq, from, i);
    for (const t of item.viaChannel) claim(hiveKey(t), q.seq, from, i);
  }
}

function buildPinnedMessages(
  derived: DerivedBoardEntry,
  members: readonly SwarmMember[],
  rawRoster: RawRoster,
  viewRefs: readonly number[],
  frames: readonly SwarmFrame[],
  startOffset: number,
): SwarmMessage[] {
  if (startOffset <= 0) return [];
  const all = derived.internalMessages;
  const pubAll = derived.publicMessages;
  const summary = derived.summary;
  const pinnedIdx = new Set<number>();
  const addIdx = (idx: number) => {
    if (idx >= 0 && idx < startOffset) pinnedIdx.add(idx);
  };

  addIdx(summary.firstTeamIdx);
  addIdx(summary.lastMonStallIdx);
  for (const idx of summary.firstBriefIdx.values()) addIdx(idx);
  for (const idx of summary.lastTeamMsgIdx.values()) addIdx(idx);
  pinActiveWakeups(all, summary, members, rawRoster, addIdx);
  for (const seq of viewRefs) addIdx(findSeqIndex(pubAll, summary.monotonicSeqs, seq));
  for (const frame of frames) addIdx(findSeqIndex(pubAll, summary.monotonicSeqs, frame.seq));

  return [...pinnedIdx]
    .sort((a, b) => a - b)
    .map((idx) => {
      const msg = pubAll[idx];
      return idx === summary.lastMonStallIdx || msg.text.length <= PINNED_TEXT_CAP
        ? msg
        : { ...msg, text: msg.text.slice(0, PINNED_TEXT_CAP) };
    });
}

function findFirstUnreadSeq(
  derived: DerivedBoardEntry,
  rawMsgs: readonly RawBoardMessage[],
  rawRoster: RawRoster,
  viewerMember: string | null,
): number | null {
  if (!viewerMember || derived.internalMessages.length === 0) return null;
  const rawMember = rawRoster.members[viewerMember];
  if (!rawMember) return null;
  const cursor = clampNonNegInt(rawMember.last_read_seq);

  let visibleFlags: boolean[] | null = null;
  if (derived.channels.length > 0) {
    const storedRole = typeof rawMember.role === "string" ? rawMember.role : "";
    const curChans = currentChannels(
      viewerMember,
      Array.isArray(rawMember.channels) ? rawMember.channels : null,
      rawMsgs,
    );
    visibleFlags = memberView(
      viewerMember,
      storedRole,
      curChans,
      rawMsgs,
      derived.channels,
    ).visible;
  }

  const start =
    derived.summary.monotonicSeqs && cursor > 0
      ? lowerBoundSeq(derived.publicMessages, cursor + 1)
      : 0;

  for (let i = start; i < derived.internalMessages.length; i++) {
    const item = derived.internalMessages[i];
    if (item.control) continue;
    const msg = item.pub;
    if (msg.seq <= cursor || msg.agent === viewerMember) continue;
    if (visibleFlags && !visibleFlags[i]) continue;
    return msg.seq;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Narrator view.json / view.html and coordinator plan.json
// ---------------------------------------------------------------------------

function parseViewJson(
  swarmId: string,
  f: FileReadResult,
): { json: Record<string, unknown> | null; mtime: number; error: string; refs: number[] } {
  if (f.size < 0) {
    viewJsonCache.delete(swarmId);
    return { json: null, mtime: 0, error: "", refs: [] };
  }
  const key = `${f.mtime}:${f.size}:${f.ino}`;
  let c = viewJsonCache.get(swarmId);
  if (!c || c.key !== key) {
    let parsed: Record<string, unknown> | null = null;
    let error = "";
    if (f.tooLarge) {
      error = "too_large";
    } else {
      try {
        const v = JSON.parse(f.text ?? "") as unknown;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          parsed = v as Record<string, unknown>;
        } else {
          error = "invalid";
        }
      } catch {
        error = "invalid";
      }
    }
    const good: ViewJsonGood | null = parsed
      ? { json: parsed, mtime: f.mtime, refs: narratorRefSeqs(parsed.attention) }
      : c?.good || null;
    c = { key, error, good };
    lruSet(viewJsonCache, swarmId, c, 128);
  }
  return {
    json: c.good?.json || null,
    mtime: c.good?.mtime || 0,
    error: c.error,
    refs: c.good?.refs || [],
  };
}

function readView(
  appData: string,
  swarmId: string,
  dir: string,
  narrator: RawMember | null,
): { etag: string; refs: number[]; view: SwarmNarratorView; rawJson: string } {
  let vdir = dir;
  let source = "swarm";
  let jf = readBrainFile(appData, join(dir, "view.json"), VIEW_MAX_BYTES);
  const conv = narrator?.conversation_id;
  if (jf.size < 0 && conv && isValidId(conv)) {
    const alt = brainPath(appData, conv, "swarm_view");
    const altJson = alt ? readBrainFile(appData, join(alt, "view.json"), VIEW_MAX_BYTES) : jf;
    if (altJson.size >= 0 && alt) {
      vdir = alt;
      source = "narrator";
      jf = altJson;
    }
  }
  const hf = readBrainFile(appData, join(vdir, "view.html"), VIEW_MAX_BYTES);
  const { json, mtime, error, refs } = parseViewJson(swarmId, jf);
  let htmlError = "";
  if (hf.tooLarge) htmlError = "too_large";
  else if (hf.size >= 0 && !hf.text?.trim()) htmlError = "empty";

  return {
    etag: `${vdir}|${jf.mtime}:${jf.size}:${jf.ino}|${hf.mtime}:${hf.size}:${hf.ino}`,
    refs,
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      source,
      json,
      jsonMtime: mtime,
      jsonError: error,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? "" : `${vdir}|${hf.mtime}:${hf.size}`,
      htmlError,
    },
    rawJson: jf.text || "",
  };
}

function normalizePlan(raw: unknown): SwarmPlan | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as { goal?: unknown; tasks?: unknown; threads?: unknown };
  const out: SwarmPlan = {};

  if (obj.goal && typeof obj.goal === "object" && !Array.isArray(obj.goal)) {
    const g = obj.goal as { title?: unknown; line?: unknown };
    const title = typeof g.title === "string" ? g.title : undefined;
    const line = typeof g.line === "string" ? g.line : undefined;
    if (title !== undefined || line !== undefined) {
      out.goal = { ...(title !== undefined ? { title } : {}), ...(line !== undefined ? { line } : {}) };
    }
  }

  if (obj.tasks && typeof obj.tasks === "object" && !Array.isArray(obj.tasks)) {
    const tasks: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.tasks as Record<string, unknown>)) {
      if (typeof v === "string") tasks[k] = v;
    }
    if (Object.keys(tasks).length > 0) out.tasks = tasks;
  }

  if (Array.isArray(obj.threads)) {
    const threads: SwarmPlanThread[] = [];
    for (let i = 0; i < obj.threads.length; i++) {
      const t = obj.threads[i];
      if (!t || typeof t !== "object" || Array.isArray(t)) continue;
      const to = t as { id?: unknown; title?: unknown; goal?: unknown; tasks?: unknown };
      const id = typeof to.id === "string" && to.id ? to.id : `thread-${i + 1}`;
      const title = typeof to.title === "string" ? to.title : "";
      const goal = typeof to.goal === "string" ? to.goal : undefined;
      const tasks = Array.isArray(to.tasks)
        ? to.tasks.filter((x): x is string => typeof x === "string")
        : [];
      threads.push({
        id,
        title,
        ...(goal !== undefined ? { goal } : {}),
        tasks,
      });
    }
    if (threads.length > 0) out.threads = threads;
  }

  return out.goal || out.tasks || out.threads ? out : null;
}

function readPlan(
  appData: string,
  dir: string,
): { plan: SwarmPlan | null; key: string; rawText: string } {
  const pf = readBrainFile(appData, join(dir, "plan.json"), VIEW_MAX_BYTES);
  let plan: SwarmPlan | null = null;
  if (pf.size >= 0 && !pf.tooLarge && pf.text) {
    try {
      plan = normalizePlan(JSON.parse(pf.text));
    } catch {
      plan = null;
    }
  }
  return {
    plan,
    key: `${pf.mtime}:${pf.size}:${pf.ino}`,
    rawText: pf.text || "",
  };
}

function collectValidFrames(
  appData: string,
  derived: DerivedBoardEntry,
  viewJson: Record<string, unknown> | null,
): SwarmFrame[] {
  const validByPath = new Map<string, SwarmFrame>();

  // Posted `Screenshot: <path> | <caption>` lines from workers, validated inside brain/.
  const postedCandidates = [...derived.frameMap.values()].slice(-MAX_POSTED_FRAMES);
  for (const f of postedCandidates) {
    const realPath = canonicalBrainFile(appData, f.path);
    if (realPath && IMAGE_MIME_BY_EXT[extname(realPath).toLowerCase()]) {
      validByPath.set(f.path, f);
    }
  }

  // Narrator view.json reel.frames (if any), validated inside brain/.
  const reel =
    viewJson && typeof viewJson.reel === "object" && viewJson.reel && !Array.isArray(viewJson.reel)
      ? (viewJson.reel as { frames?: unknown })
      : null;
  if (Array.isArray(reel?.frames)) {
    for (const raw of reel.frames.slice(0, MAX_REEL_FRAMES)) {
      if (!raw || typeof raw !== "object") continue;
      const rf = raw as { path?: unknown; seq?: unknown; caption?: unknown; agent?: unknown };
      if (typeof rf.path !== "string") continue;
      const realPath = canonicalBrainFile(appData, rf.path);
      if (!realPath || !IMAGE_MIME_BY_EXT[extname(realPath).toLowerCase()]) continue;
      const seq = Math.floor(Number(rf.seq) || 0);
      const matchedIdx = seq > 0 ? findSeqIndex(derived.publicMessages, derived.summary.monotonicSeqs, seq) : -1;
      const matchedMsg = matchedIdx >= 0 ? derived.publicMessages[matchedIdx] : null;
      const existing = validByPath.get(rf.path);
      validByPath.set(rf.path, {
        seq: seq || existing?.seq || 0,
        agent:
          (typeof rf.agent === "string" && rf.agent) ||
          matchedMsg?.agent ||
          existing?.agent ||
          "",
        path: rf.path,
        caption:
          (typeof rf.caption === "string" ? rf.caption.slice(0, 120) : "") ||
          existing?.caption ||
          "",
        time: matchedMsg?.time || existing?.time || "",
        timeMs: matchedMsg?.timeMs ?? existing?.timeMs ?? null,
      });
    }
  }

  return [...validByPath.values()].slice(-MAX_REEL_FRAMES);
}

// ---------------------------------------------------------------------------
// Public Snapshot, Status Summary, Pagination & Raw Readers
// ---------------------------------------------------------------------------

export interface BuildSnapshotOptions {
  viewerConversationId?: string | null;
  viewerMember?: string | null;
  tail?: number;
  fallbackTitle?: string;
}

/**
 * Builds a complete, schema-validated `SwarmSnapshot` from on-disk Antigravity swarm files.
 */
export function buildSwarmSnapshot(
  appData: string,
  swarmId: string,
  opts: BuildSnapshotOptions = {},
): SwarmSnapshot {
  const dir = swarmDir(appData, swarmId);
  if (!dir) {
    throw new Error(`Invalid swarm path for id "${swarmId}"`);
  }

  const membersFile = readBrainFile(appData, join(dir, "members.json"));
  const board = readBrainBoard(appData, join(dir, "board.jsonl"));
  const roster = parseRoster(membersFile.text);
  const msgs = board.msgs;
  const names = rosterNames(roster);
  const title = roster.title || opts.fallbackTitle || "";
  const head = msgs.length
    ? clampNonNegInt(msgs[msgs.length - 1].seq) || msgs.length
    : 0;

  const transcripts = new Map<string, TranscriptSummaryResult>(
    names.map((n) => {
      const m = roster.members[n];
      return [n, summarizeTranscript(appData, m?.conversation_id, { retainTail: !isMemberKilled(m) })];
    }),
  );
  const trKeys = names.map((n) => `${n}:${transcripts.get(n)?.key ?? "-"}`).join(",");

  const narratorName = pickNarrator(roster);
  const vf = readView(
    appData,
    swarmId,
    dir,
    narratorName ? (roster.members[narratorName] ?? null) : null,
  );
  const boardKey = `${board.mtime}:${board.size}:${board.ino}`;
  const derived = computeDerivedBoard(
    `${appData}\0${swarmId}`,
    boardKey,
    board.epoch,
    roster,
    names,
    msgs,
  );
  const { plan, key: planKey } = readPlan(appData, dir);
  const frames = collectValidFrames(appData, derived, vf.view.json);

  const now = Date.now();
  const failures = new Map<string, SwarmFailure | null>(
    names.map((n) => [n, stepFailure(transcripts.get(n)?.summary ?? null, now)]),
  );
  const stuckKeys = names
    .map((n) => {
      const f = failures.get(n);
      const mt = transcripts.get(n)?.summary?.mtime || 0;
      return `${f ? f.kind : ""}${mt && now - mt > STUCK_MS ? "s" : ""}`;
    })
    .join(",");

  const members: SwarmMember[] = names.map((name) => {
    const m = roster.members[name];
    const lastReadSeq = clampNonNegInt(m.last_read_seq);
    const tr = transcripts.get(name)?.summary ?? null;
    const role = roleOf(name, m);

    let unread = Math.max(0, head - lastReadSeq);
    let memberChannels: string[] | undefined;
    if (derived.channels.length > 0) {
      const storedRole = typeof m.role === "string" ? m.role : "";
      const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      unread = visibleUnread(name, storedRole, current, msgs, lastReadSeq, derived.channels);
      memberChannels = effectiveChannels(storedRole, current, name);
    }

    const postStats = derived.posts.get(name);
    const model = m.model || m.applied_model || m.desired_model || "";

    return {
      name,
      conversationId: m.conversation_id || "",
      role,
      model,
      status: statusOf(m, tr),
      wakeMode: m.wake_mode || "",
      ...(typeof m.workspace_mode === "string" && m.workspace_mode
        ? { workspaceMode: m.workspace_mode }
        : {}),
      ...(typeof m.workspace === "string" && m.workspace ? { workspace: m.workspace } : {}),
      unread: clampNonNegInt(unread),
      posts: clampNonNegInt(postStats?.posts ?? 0),
      lastPostSeq: clampNonNegInt(postStats?.lastPostSeq ?? 0),
      lastPostTime: postStats?.lastPostTime ?? "",
      lastReadSeq,
      steps: clampNonNegInt(tr?.steps ?? 0),
      activity: tr?.activity || "",
      activityKind: tr?.activityKind || "",
      replied: Boolean(tr?.replied),
      replyAsk: tr?.replyAsk || "",
      narrator: narratorRank(name, m) >= 0,
      roleWorker: isRoleWorker(name, m),
      failure: failures.get(name) ?? null,
      transcriptMtime: tr?.mtime || 0,
      ...(memberChannels ? { channels: memberChannels } : {}),
    };
  });

  members.sort(
    (a, b) =>
      (a.role === "coordinator" ? 0 : 1) - (b.role === "coordinator" ? 0 : 1) ||
      a.name.localeCompare(b.name),
  );

  const nm = narratorName ? (members.find((m) => m.name === narratorName) ?? null) : null;
  const narratorState = narratorStateOf(nm);
  const narrator: SwarmNarratorInfo | null = nm
    ? {
        name: nm.name,
        conversationId: nm.conversationId,
        state: narratorState,
        reason: nm.failure?.kind || "",
        detail: nm.failure?.text || "",
        lastReadSeq: clampNonNegInt(nm.lastReadSeq ?? 0),
        transcriptMtime: nm.transcriptMtime,
      }
    : null;

  const systemAttention = computeSystemAttention(members, transcripts, now);

  let activeCount = 0;
  let waitingCount = 0;
  let killedCount = 0;
  for (const m of members) {
    if (m.roleWorker || m.narrator) continue;
    if (m.status === "working") activeCount++;
    else if (m.status === "waiting") waitingCount++;
    else if (m.status === "killed") killedCount++;
  }

  let lastPostTime = "";
  for (let i = derived.internalMessages.length - 1; i >= 0; i--) {
    if (!derived.internalMessages[i].control && derived.internalMessages[i].pub.time) {
      lastPostTime = derived.internalMessages[i].pub.time;
      break;
    }
  }
  if (!lastPostTime && derived.publicMessages.length > 0) {
    lastPostTime = derived.publicMessages[derived.publicMessages.length - 1].time;
  }

  const tailLimit = opts.tail === undefined ? DEFAULT_TAIL : opts.tail;
  const allMessages = derived.publicMessages;
  const totalMessages = allMessages.length;
  const messagesOffset =
    tailLimit > 0 && totalMessages > tailLimit ? totalMessages - tailLimit : 0;
  const messages = messagesOffset > 0 ? allMessages.slice(messagesOffset) : allMessages;
  const pinnedMessages =
    messagesOffset > 0
      ? buildPinnedMessages(derived, members, roster, vf.refs, frames, messagesOffset)
      : [];

  const viewerMember = opts.viewerMember ?? null;
  const firstUnreadSeq = findFirstUnreadSeq(derived, msgs, roster, viewerMember);

  const sourceKey = `${membersFile.mtime}:${membersFile.size}:${membersFile.ino}|${boardKey}:${board.epoch}`;
  const rawEtag = `${swarmId}|${viewerMember || ""}|${tailLimit}|${sourceKey}|${title}|${trKeys}|${vf.etag}|${planKey}|${stuckKeys}|${frames.length}`;
  const etag = createHash("sha256").update(rawEtag).digest("hex").slice(0, 32);

  return {
    hasSwarm: true,
    conversationId: opts.viewerConversationId ?? swarmId,
    swarmId,
    member: viewerMember,
    title,
    etag,
    head,
    members,
    messages,
    messagesOffset,
    totalMessages,
    pinnedMessages,
    channels: derived.channels.map((c) => c.name),
    edges: derived.edgeList,
    plan,
    frames,
    view: vf.view.exists ? vf.view : null,
    narrator,
    narratorState,
    systemAttention,
    firstUnreadSeq,
    lastPostTime,
    activeCount,
    waitingCount,
    killedCount,
  };
}

/**
 * Computes a compact `SwarmStatusSummary` for batch polling (`swarm.status-batch`).
 */
export function readSwarmStatusSummary(
  appData: string,
  swarmId: string,
  viewerMember: string | null = null,
  fallbackTitle = "",
): SwarmStatusSummary {
  const snap = buildSwarmSnapshot(appData, swarmId, {
    viewerMember,
    tail: 1,
    fallbackTitle,
  });
  const viewAttentionCount = Array.isArray(snap.view?.json?.attention)
    ? snap.view.json.attention.length
    : 0;
  return {
    hasSwarm: true,
    title: snap.title,
    activeCount: snap.activeCount,
    waitingCount: snap.waitingCount,
    killedCount: snap.killedCount,
    attentionCount: snap.systemAttention.length + viewAttentionCount,
    head: snap.head,
    member: viewerMember,
  };
}

export interface SliceMessagesQuery {
  before: number;
  limit?: number;
  fromSeq?: number;
}

/**
 * Pure pagination helper slicing `[offset, before)` from an ordered `SwarmMessage[]` array.
 */
export function sliceEarlierMessages(
  allMessages: readonly SwarmMessage[],
  query: SliceMessagesQuery,
  monotonic = true,
): SwarmMessagesPageOutput {
  const totalMessages = allMessages.length;
  const clampedBefore = Math.max(0, Math.min(Math.floor(query.before), totalMessages));
  if (clampedBefore === 0) {
    return { messages: [], offset: 0, before: 0, totalMessages };
  }

  const step =
    query.limit && Number.isSafeInteger(query.limit) && query.limit > 0
      ? Math.min(query.limit, 1000)
      : DEFAULT_TAIL;

  let start: number;
  if (query.fromSeq && query.fromSeq > 0) {
    const idx = findSeqIndex(allMessages, monotonic, query.fromSeq);
    if (idx < 0 || idx >= clampedBefore) {
      return { messages: [], offset: clampedBefore, before: clampedBefore, totalMessages };
    }
    start = Math.max(0, clampedBefore - Math.ceil((clampedBefore - idx) / step) * step);
  } else {
    start = Math.max(0, clampedBefore - step);
  }

  return {
    messages: allMessages.slice(start, clampedBefore),
    offset: start,
    before: clampedBefore,
    totalMessages,
  };
}

/**
 * Reads an earlier page of board messages without scanning member transcripts or views.
 */
export function readMessagesPage(
  appData: string,
  swarmId: string,
  query: SliceMessagesQuery,
): SwarmMessagesPageOutput {
  const dir = swarmDir(appData, swarmId);
  if (!dir) return { messages: [], offset: 0, before: 0, totalMessages: 0 };

  const membersFile = readBrainFile(appData, join(dir, "members.json"));
  const board = readBrainBoard(appData, join(dir, "board.jsonl"));
  const roster = parseRoster(membersFile.text);
  const names = rosterNames(roster);
  const derived = computeDerivedBoard(
    `${appData}\0${swarmId}`,
    `${board.mtime}:${board.size}:${board.ino}`,
    board.epoch,
    roster,
    names,
    board.msgs,
  );
  return sliceEarlierMessages(derived.publicMessages, query, derived.summary.monotonicSeqs);
}

/**
 * Reads the raw text files of a swarm (`members.json`, `board.jsonl`, `plan.json`, `view.json`),
 * strictly enforcing `withinBrain`.
 */
export function readRawSwarmFiles(appData: string, swarmId: string): SwarmRawOutput {
  const dir = swarmDir(appData, swarmId);
  if (!dir) return { members: "", board: "", plan: "", view: "" };

  const membersText = readBrainFile(appData, join(dir, "members.json")).text || "";
  const boardPath = join(dir, "board.jsonl");
  let boardText = "";
  if (withinBrain(appData, boardPath, true)) {
    try {
      boardText = readFileSync(boardPath, "utf-8");
    } catch {
      boardText = "";
    }
  }
  const planText = readBrainFile(appData, join(dir, "plan.json"), VIEW_MAX_BYTES).text || "";
  const roster = parseRoster(membersText);
  const narratorName = pickNarrator(roster);
  const viewText = readView(
    appData,
    swarmId,
    dir,
    narratorName ? (roster.members[narratorName] ?? null) : null,
  ).rawJson;

  return {
    members: membersText,
    board: boardText,
    plan: planText,
    view: viewText,
  };
}

/**
 * Looks up a single member's conversationId and live status on a swarm's roster.
 */
export function readMemberRosterStatus(
  appData: string,
  swarmId: string,
  memberName: string,
): { conversationId: string; status: SwarmMemberStatus } | null {
  const dir = swarmDir(appData, swarmId);
  if (!dir) return null;
  const membersFile = readBrainFile(appData, join(dir, "members.json"));
  const roster = parseRoster(membersFile.text);
  const m = roster.members[memberName];
  if (!m || typeof m !== "object") return null;
  const convId = m.conversation_id || "";
  const tr = summarizeTranscript(appData, convId, { retainTail: !isMemberKilled(m) });
  return {
    conversationId: convId,
    status: statusOf(m, tr.summary),
  };
}

// ---------------------------------------------------------------------------
// Structured Live Worker Transcript Reader
// ---------------------------------------------------------------------------

function formatArgsPreview(args: Record<string, unknown> | undefined): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (key === "toolSummary" || key === "toolAction") continue;
    const raw = unquote(value).replace(/\s+/g, " ").trim();
    if (!raw) continue;
    const clipped = raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
    parts.push(`${key}=${clipped}`);
    if (parts.length >= 3) break;
  }
  if (!parts.length) return undefined;
  const joined = parts.join(", ");
  return joined.length > 160 ? `${joined.slice(0, 159)}…` : joined;
}

function formatSystemMessageText(content: string): string {
  const idx = content.indexOf(SYSTEM_MSG_TAG);
  if (idx >= 0) {
    const inner = content
      .slice(idx + SYSTEM_MSG_TAG.length)
      .replace(/\n<\/SYSTEM_MESSAGE>\s*$/, "")
      .trim();
    const env = MESSAGE_ENVELOPE_RE.exec(inner);
    if (env) {
      return truncateText(`[${env[1]}] ${env[2].trim()}`, 2_000);
    }
    return truncateText(inner, 2_000);
  }
  return truncateText(content.trim(), 2_000);
}

function parseTranscriptStep(raw: RawTranscriptStep, fallbackIndex: number): TranscriptStep {
  const index =
    typeof raw.step_index === "number" && Number.isFinite(raw.step_index)
      ? Math.floor(raw.step_index)
      : fallbackIndex;
  const type = String(raw.type || "UNKNOWN");
  const status = String(raw.status || "");
  const timestamp =
    typeof raw.created_at === "string" && raw.created_at ? raw.created_at : undefined;

  const step: TranscriptStep = {
    index,
    type,
    status,
    ...(timestamp ? { timestamp } : {}),
  };

  if (typeof raw.thinking === "string" && raw.thinking.trim()) {
    step.thinking = truncateText(raw.thinking.trim(), 8_000);
  }

  if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
    const calls: TranscriptToolCall[] = [];
    for (const tc of raw.tool_calls) {
      if (!tc || typeof tc !== "object" || !tc.name) continue;
      const preview = formatArgsPreview(tc.args);
      calls.push({
        name: String(tc.name),
        summary: describeToolCall(tc) || String(tc.name),
        ...(preview ? { argsPreview: preview } : {}),
      });
    }
    if (calls.length > 0) step.toolCalls = calls;
  }

  const content = typeof raw.content === "string" ? raw.content : "";
  if (type === "ERROR_MESSAGE") {
    const errText =
      (typeof raw.error === "string" && raw.error.trim()) || content.trim() || "Model error";
    step.error = truncateText(errText, 2_000);
  } else {
    if (typeof raw.error === "string" && raw.error.trim()) {
      step.error = truncateText(raw.error.trim(), 2_000);
    }
    if (content.trim()) {
      if (type === "SYSTEM_MESSAGE") {
        step.text = formatSystemMessageText(content);
      } else if (type === "GENERIC") {
        step.text = truncateText(content.trim(), 2_000);
      } else if (type === "USER_INPUT") {
        step.text = truncateText(content.trim(), 8_000);
      } else {
        step.text = truncateText(content.trim(), 16_000);
      }
    }
  }

  return step;
}

export interface MemberTranscriptReadResult {
  totalSteps: number;
  steps: TranscriptStep[];
  mtime: number;
  size: number;
  ino: number;
}

/**
 * Reads and parses a member's `transcript.jsonl` into structured `TranscriptStep[]`
 * for live worker inspection, reading only the tail window when the file is large.
 */
export function readMemberTranscript(
  appData: string,
  convId: string,
  tail = 100,
): MemberTranscriptReadResult {
  const empty: MemberTranscriptReadResult = {
    totalSteps: 0,
    steps: [],
    mtime: 0,
    size: -1,
    ino: 0,
  };
  if (!convId || !isValidId(convId)) return empty;
  const filePath = transcriptPath(appData, convId);
  if (!filePath || !withinBrain(appData, filePath, true)) return empty;

  const s = statOf(filePath);
  if (s.size < 0) return empty;

  const limit = Math.max(1, Math.min(500, Math.floor(tail || 100)));
  let rawLines: string[] = [];
  let isPartial = false;

  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const fs = fstatSync(fd);
    if (fs.size > TRANSCRIPT_MAX_TAIL_BYTES) {
      isPartial = true;
      const startPos = fs.size - TRANSCRIPT_MAX_TAIL_BYTES;
      const buf = readExact(fd, TRANSCRIPT_MAX_TAIL_BYTES, startPos);
      if (buf) {
        const firstNl = buf.indexOf(0x0a);
        rawLines = nonEmptyLines(firstNl >= 0 ? buf.subarray(firstNl + 1) : buf);
      }
    } else {
      const buf = readExact(fd, fs.size, 0);
      if (buf) rawLines = nonEmptyLines(buf);
    }
  } catch {
    return empty;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const parsed: TranscriptStep[] = [];
  const sliceStart = Math.max(0, rawLines.length - limit);
  for (let i = sliceStart; i < rawLines.length; i++) {
    try {
      const obj = JSON.parse(rawLines[i]) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed.push(parseTranscriptStep(obj as RawTranscriptStep, i));
      }
    } catch {
      // Skip torn trailing line.
    }
  }

  const lastParsed = parsed[parsed.length - 1];
  const inferredTotal =
    lastParsed && lastParsed.index >= 0 ? lastParsed.index + 1 : rawLines.length;
  const totalSteps = isPartial ? Math.max(inferredTotal, parsed.length) : Math.max(rawLines.length, inferredTotal);

  return {
    totalSteps: clampNonNegInt(totalSteps),
    steps: parsed,
    mtime: s.mtime,
    size: s.size,
    ino: s.ino,
  };
}

// ---------------------------------------------------------------------------
// Brain Image Reader (strict containment + extension + size cap)
// ---------------------------------------------------------------------------

/**
 * Safely reads a screenshot/image inside `<appData>/brain/` as a base64 data URL.
 * Rejects any path outside `<appData>/brain/`, symlinks escaping brain, unsupported extensions,
 * or files exceeding 5 MB.
 */
export function readBrainImage(appData: string, targetPath: string): SwarmFrameImageOutput {
  if (!appData || !targetPath) {
    return { dataUrl: null, mimeType: null, error: "Invalid image path" };
  }

  const realPath = canonicalBrainFile(appData, targetPath);
  if (!realPath) {
    return { dataUrl: null, mimeType: null, error: "Image path is outside brain directory" };
  }

  const ext = extname(realPath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    return { dataUrl: null, mimeType: null, error: "Unsupported image extension" };
  }

  try {
    const s = statSync(realPath);
    if (!s.isFile()) {
      return { dataUrl: null, mimeType: null, error: "Target is not a regular file" };
    }
    if (s.size > MAX_FRAME_BYTES) {
      return { dataUrl: null, mimeType: null, error: "Image exceeds 5 MB limit" };
    }
    const bytes = readFileSync(realPath);
    return {
      dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
      mimeType,
    };
  } catch {
    return { dataUrl: null, mimeType: null, error: "Failed to read image file" };
  }
}

/**
 * Clears internal engine caches (primarily useful in unit tests).
 */
export function resetEngineCaches(): void {
  fileCache.clear();
  boardFileCache.clear();
  transcriptCache.clear();
  transcriptTails.clear();
  transcriptTailBytes = 0;
  undeliveredMsgCache.clear();
  derivedBoardCache.clear();
  viewJsonCache.clear();
}
