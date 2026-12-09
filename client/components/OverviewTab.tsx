import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  swarmFrameImageRpc,
  type SwarmFrame,
  type SwarmMember,
  type SwarmMessage,
  type SwarmSnapshot,
  type SwarmSystemAttention,
} from "../../shared/contracts";
import {
  Badge,
  EmptyBox,
  StatusDot,
  formatClockTime,
  formatDuration,
  formatRelativeTime,
  useSwarmTheme,
  type BadgeTone,
  type SwarmTheme,
} from "../theme";

export interface OverviewTabProps {
  agentId: string;
  snapshot: SwarmSnapshot;
  theme: PluginTheme;
  compact?: boolean;
  onSelectMember: (memberName: string) => void;
  onJumpToSeq: (seq: number) => void;
  onPrefillComposer: (text: string) => void;
}

interface CachedFrameImage {
  dataUrl: string | null;
  error?: string;
}

const MAX_FRAME_CACHE_ENTRIES = 60;
const frameImageCache = new Map<string, CachedFrameImage>();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const ROLE_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;
const DONE_POST_RE = /^(@#?[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i;
const WAITING_ASK_RE = /\?|could you|can you|please|ping me|waiting on/i;

type PlanTaskState = "done" | "active" | "blocked" | "review" | "queued";

function isRoleWorkerName(
  name: string,
  memberByName: ReadonlyMap<string, SwarmMember>,
): boolean {
  const m = memberByName.get(name);
  return Boolean(m && (m.roleWorker || m.narrator)) || ROLE_NAME_RE.test(name);
}

function isCoordinatorName(
  name: string,
  memberByName: ReadonlyMap<string, SwarmMember>,
): boolean {
  const m = memberByName.get(name);
  return m?.role === "coordinator" || name === "coordinator";
}

function isDeliverablePlanTask(
  name: string,
  memberByName: ReadonlyMap<string, SwarmMember>,
): boolean {
  return !isRoleWorkerName(name, memberByName) && !isCoordinatorName(name, memberByName);
}

function isDonePost(msg: SwarmMessage | undefined | null): boolean {
  return Boolean(msg && DONE_POST_RE.test(msg.text.trim()));
}

function planTaskLabel(state: PlanTaskState): string {
  switch (state) {
    case "done":
      return "Done";
    case "active":
      return "Active";
    case "blocked":
      return "Blocked";
    case "review":
      return "In review";
    case "queued":
      return "Queued";
  }
}

function planTaskTone(state: PlanTaskState): BadgeTone {
  switch (state) {
    case "done":
    case "active":
      return "success";
    case "blocked":
      return "danger";
    case "review":
      return "warning";
    case "queued":
      return "neutral";
  }
}

function setFrameCacheEntry(key: string, value: CachedFrameImage): void {
  if (frameImageCache.size >= MAX_FRAME_CACHE_ENTRIES && !frameImageCache.has(key)) {
    const oldestKey = frameImageCache.keys().next().value;
    if (oldestKey !== undefined) {
      frameImageCache.delete(oldestKey);
    }
  }
  frameImageCache.set(key, value);
}

function fileBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function cleanSnippet(text: string, maxLen: number = 110): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) {
    return oneLine;
  }
  return `${oneLine.slice(0, maxLen - 1).trimEnd()}…`;
}

// ----- Sanitized Narrator View model (mirrors swarm_board/app.js sanitizeView) -----

const ATTENTION_KINDS = [
  "decision",
  "failure",
  "review",
  "stuck",
  "quota",
  "error",
  "fyi",
] as const;
type NarratorAttentionKind = (typeof ATTENTION_KINDS)[number];

const SEVERITIES = ["high", "med", "low"] as const;
type NarratorSeverity = (typeof SEVERITIES)[number];

const WORKSTREAM_STATES = [
  "queued",
  "active",
  "blocked",
  "review",
  "done",
  "failed",
] as const;
type WorkstreamState = (typeof WORKSTREAM_STATES)[number];

interface SanitizedRef {
  seq?: number;
  member?: string;
  verified: boolean;
}

interface SanitizedAttention {
  id: string;
  kind: NarratorAttentionKind;
  severity: NarratorSeverity;
  title: string;
  why: string;
  refs: SanitizedRef[];
}

interface SanitizedWorkstream {
  id: string;
  title: string;
  owners: string[];
  state: WorkstreamState;
  note: string;
  refs: SanitizedRef[];
}

interface SanitizedTextItem {
  id: string;
  text: string;
  refs: SanitizedRef[];
}

interface SanitizedNarratorView {
  version: number;
  asOfSeq: number;
  updatedAt: string;
  headline: string;
  phase: { label: string; index: number; total: number } | null;
  attention: SanitizedAttention[];
  workstreams: SanitizedWorkstream[];
  milestones: SanitizedTextItem[];
  risks: SanitizedTextItem[];
  feedbackAck: { throughSeq: number; text: string } | null;
  validIds: Set<string>;
}

const ITEM_ID_RE = /^[a-z0-9-]{1,40}$/;

function asStr(v: unknown, maxLen: number): string {
  if (typeof v !== "string") {
    return "";
  }
  return v.trim().slice(0, maxLen);
}

function asPosInt(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function sanitizeRefs(
  raw: unknown,
  head: number,
  rosterNames: ReadonlySet<string>,
): SanitizedRef[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: SanitizedRef[] = [];
  for (const entry of raw.slice(0, 12)) {
    if (!isRecord(entry)) {
      continue;
    }
    const seq = asPosInt(entry.seq);
    if (seq > 0) {
      out.push({ seq, verified: head === 0 || seq <= head });
      continue;
    }
    const member = asStr(entry.member, 60);
    if (member) {
      out.push({ member, verified: rosterNames.has(member) });
    }
  }
  return out;
}

function sanitizeNarratorJson(
  raw: Record<string, unknown> | null,
  head: number,
  rosterNames: ReadonlySet<string>,
): SanitizedNarratorView | null {
  if (!raw || !isRecord(raw)) {
    return null;
  }
  const validIds = new Set<string>();
  const registerId = (candidate: unknown, fallback: string): string => {
    const s = asStr(candidate, 40).toLowerCase();
    const id = ITEM_ID_RE.test(s) ? s : fallback;
    validIds.add(id);
    return id;
  };

  const attentionRaw = Array.isArray(raw.attention) ? raw.attention.slice(0, 30) : [];
  const attention: SanitizedAttention[] = [];
  for (let i = 0; i < attentionRaw.length; i += 1) {
    const item = attentionRaw[i];
    if (!isRecord(item)) {
      continue;
    }
    const title = asStr(item.title, 200);
    if (!title) {
      continue;
    }
    const rawKind = asStr(item.kind, 20) as NarratorAttentionKind;
    const kind: NarratorAttentionKind = ATTENTION_KINDS.includes(rawKind) ? rawKind : "fyi";
    const rawSev = asStr(item.severity, 10) as NarratorSeverity;
    const severity: NarratorSeverity = SEVERITIES.includes(rawSev) ? rawSev : "med";
    attention.push({
      id: registerId(item.id, `att-${i + 1}`),
      kind,
      severity,
      title,
      why: asStr(item.why, 400),
      refs: sanitizeRefs(item.refs, head, rosterNames),
    });
  }
  attention.sort(
    (a, b) =>
      ATTENTION_KINDS.indexOf(a.kind) - ATTENTION_KINDS.indexOf(b.kind) ||
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
  );

  const wsRaw = Array.isArray(raw.workstreams) ? raw.workstreams.slice(0, 40) : [];
  const workstreams: SanitizedWorkstream[] = [];
  for (let i = 0; i < wsRaw.length; i += 1) {
    const item = wsRaw[i];
    if (!isRecord(item)) {
      continue;
    }
    const title = asStr(item.title, 160);
    if (!title) {
      continue;
    }
    const rawState = asStr(item.state, 20) as WorkstreamState;
    const state: WorkstreamState = WORKSTREAM_STATES.includes(rawState) ? rawState : "queued";
    const owners = Array.isArray(item.owners)
      ? item.owners
          .slice(0, 8)
          .map((o) => asStr(o, 60))
          .filter(Boolean)
      : [];
    workstreams.push({
      id: registerId(item.id, `ws-${i + 1}`),
      title,
      owners,
      state,
      note: asStr(item.note, 300),
      refs: sanitizeRefs(item.refs, head, rosterNames),
    });
  }

  const parseTextList = (arr: unknown, prefix: string): SanitizedTextItem[] => {
    if (!Array.isArray(arr)) {
      return [];
    }
    const items: SanitizedTextItem[] = [];
    for (let i = 0; i < Math.min(arr.length, 30); i += 1) {
      const entry = arr[i];
      if (!isRecord(entry)) {
        continue;
      }
      const text = asStr(entry.text, 300);
      if (!text) {
        continue;
      }
      items.push({
        id: registerId(entry.id, `${prefix}-${i + 1}`),
        text,
        refs: sanitizeRefs(entry.refs, head, rosterNames),
      });
    }
    return items;
  };

  let phase: SanitizedNarratorView["phase"] = null;
  if (isRecord(raw.phase)) {
    const label = asStr(raw.phase.label, 40);
    if (label) {
      phase = {
        label,
        index: asPosInt(raw.phase.index),
        total: asPosInt(raw.phase.total),
      };
    }
  }

  let feedbackAck: SanitizedNarratorView["feedbackAck"] = null;
  if (isRecord(raw.feedback_ack)) {
    const text = asStr(raw.feedback_ack.text, 300);
    if (text) {
      feedbackAck = {
        throughSeq: asPosInt(raw.feedback_ack.through_seq),
        text,
      };
    }
  }

  return {
    version: asPosInt(raw.version) || 1,
    asOfSeq: asPosInt(raw.as_of_seq),
    updatedAt: asStr(raw.updated_at, 40),
    headline: asStr(raw.headline, 300),
    phase,
    attention,
    workstreams,
    milestones: parseTextList(raw.milestones, "ms"),
    risks: parseTextList(raw.risks, "risk"),
    feedbackAck,
    validIds,
  };
}

function workstreamTone(state: WorkstreamState): BadgeTone {
  if (state === "active" || state === "done") {
    return "success";
  }
  if (state === "blocked" || state === "failed") {
    return "danger";
  }
  if (state === "review") {
    return "warning";
  }
  return "neutral";
}

function attentionKindTone(kind: NarratorAttentionKind, severity: NarratorSeverity): BadgeTone {
  if (kind === "failure" || kind === "error") {
    return "danger";
  }
  if (kind === "quota" || kind === "stuck" || kind === "decision" || severity === "high") {
    return "warning";
  }
  if (kind === "review") {
    return "accent";
  }
  return "neutral";
}

// ----- Lazy Screenshot Frame Card -----

interface FrameCardProps {
  agentId: string;
  frame: SwarmFrame;
  theme: PluginTheme;
  st: SwarmTheme;
  onOpenPreview: (frame: SwarmFrame, dataUrl: string | null) => void;
}

function FrameCard({ agentId, frame, theme, st, onOpenPreview }: FrameCardProps) {
  const fetchFrameImage = useRpc(swarmFrameImageRpc);
  const cacheKey = `${agentId}:${frame.path}`;
  const cached = frameImageCache.get(cacheKey);
  const [imageState, setImageState] = useState<{
    loading: boolean;
    dataUrl: string | null;
    error?: string;
  }>(() =>
    cached
      ? { loading: false, dataUrl: cached.dataUrl, error: cached.error }
      : { loading: true, dataUrl: null },
  );

  useEffect(() => {
    const existing = frameImageCache.get(cacheKey);
    if (existing) {
      setImageState({ loading: false, dataUrl: existing.dataUrl, error: existing.error });
      return;
    }
    let cancelled = false;
    setImageState({ loading: true, dataUrl: null });
    void fetchFrameImage({ agentId, path: frame.path })
      .then((res) => {
        if (cancelled) {
          return;
        }
        const entry: CachedFrameImage = { dataUrl: res.dataUrl, error: res.error };
        setFrameCacheEntry(cacheKey, entry);
        setImageState({ loading: false, dataUrl: res.dataUrl, error: res.error });
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setFrameCacheEntry(cacheKey, { dataUrl: null, error: msg });
        setImageState({ loading: false, dataUrl: null, error: msg });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, cacheKey, fetchFrameImage, frame.path]);

  const timeLabel = formatClockTime(frame.timeMs ?? frame.time);

  return (
    <Pressable
      onPress={() => onOpenPreview(frame, imageState.dataUrl)}
      accessibilityRole="button"
      accessibilityLabel={`Inspect screenshot: ${frame.caption || fileBasename(frame.path)}`}
      style={({ pressed }) => [
        styles.frameCard,
        {
          backgroundColor: st.colors.surface1,
          borderColor: pressed ? st.colors.accent : st.colors.border,
        },
      ]}
    >
      <View style={[styles.frameThumbWrap, { backgroundColor: st.field }]}>
        {imageState.loading ? (
          <ActivityIndicator size="small" color={st.colors.foregroundMuted} />
        ) : imageState.dataUrl ? (
          <Image
            source={{ uri: imageState.dataUrl }}
            style={styles.frameThumbImg}
            resizeMode="cover"
          />
        ) : (
          <View style={styles.frameThumbFallback}>
            <Icon name="Image" size={20} color={st.faint} />
            <Text style={[styles.frameFallbackText, { color: st.faint }]} numberOfLines={2}>
              {imageState.error || "Image unavailable"}
            </Text>
          </View>
        )}
        <View style={styles.frameSeqOverlay}>
          <Badge label={`#${frame.seq}`} theme={theme} mono />
        </View>
      </View>

      <View style={styles.frameCardBody}>
        <Text style={[styles.frameCaption, { color: st.colors.foreground }]} numberOfLines={2}>
          {frame.caption || fileBasename(frame.path)}
        </Text>
        <View style={styles.frameMetaRow}>
          <Text
            style={[styles.frameMetaText, { color: st.colors.foregroundMuted }]}
            numberOfLines={1}
          >
            @{frame.agent}
          </Text>
          {timeLabel ? (
            <Text style={[styles.frameMetaText, { color: st.faint }]} numberOfLines={1}>
              {timeLabel}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

// ----- Sandboxed Narrator HTML Iframe (Web only, opt-in) -----

interface WebNarratorIframeProps {
  html: string;
  htmlKey: string;
  viewJson: Record<string, unknown> | null;
  snapshot: SwarmSnapshot;
  st: SwarmTheme;
  validIds: ReadonlySet<string>;
  rosterNames: ReadonlySet<string>;
  onSelectMember: (name: string) => void;
  onJumpToSeq: (seq: number) => void;
  onPrefillComposer: (text: string) => void;
  onFallbackToPlain: (reason: string) => void;
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function buildNarratorSrcDoc(
  html: string,
  viewJson: Record<string, unknown> | null,
  snapshot: SwarmSnapshot,
  st: SwarmTheme,
): string {
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; " +
    "object-src 'none'; form-action 'none'; base-uri 'none'";
  const c = st.colors;
  const payload = {
    view: viewJson,
    meta: {
      head: snapshot.head,
      narrator: snapshot.narrator?.name ?? "",
      members: snapshot.members
        .filter((m) => !m.roleWorker)
        .map((m) => ({ name: m.name, role: m.role, status: m.status })),
    },
  };
  const bootstrap = `(()=>{
    const p=window.parent;
    const send=(m)=>{try{p.postMessage(m,'*');}catch{}};
    let data=null,meta=null;
    try{const el=document.getElementById('narrator-data');const d=JSON.parse(el?el.textContent:'null');data=d?.view??null;meta=d?.meta??null;}catch{}
    const subs=[];
    const report=(e)=>send({type:'ERROR',message:String(e?.message||e||'error').slice(0,300)});
    const emitHeight=()=>send({type:'RENDERED',height:Math.ceil(Math.max(document.documentElement?.scrollHeight||0,document.body?.scrollHeight||0))});
    window.narrator=Object.freeze({
      get data(){return data;},
      get meta(){return meta;},
      onData(fn){if(typeof fn==='function'){subs.push(fn);if(data){try{fn(data,meta);}catch(e){report(e);}emitHeight();}}},
      navigate(action){if(action&&typeof action==='object'){send({type:'NAVIGATE',action:{type:String(action.type||''),target:action.target}});}},
      feedback(id){send({type:'FEEDBACK_INTENT',target_id:String(id||'')});}
    });
    window.addEventListener('error',(e)=>report(e.error||e.message));
    window.addEventListener('unhandledrejection',(e)=>report(e.reason));
    const start=()=>{for(const fn of subs){try{fn(data,meta);}catch(e){report(e);}}emitHeight();};
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
  })();`;

  return [
    "<!doctype html>",
    `<html data-theme="${st.isDark ? "dark" : "light"}">`,
    "<head>",
    `<meta charset="utf-8" />`,
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    "<style>",
    `:root{color-scheme:${st.isDark ? "dark" : "light"};--background:${c.surface0};--card:${c.surface1};--secondary:${c.surface2};--border:${c.border};--foreground:${c.foreground};--muted-foreground:${c.foregroundMuted};--primary:${c.accent};--primary-foreground:${c.accentForeground};--error:${c.statusDanger};}`,
    `body{margin:0;padding:12px;background:${c.surface0};color:${c.foreground};font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.5;}`,
    "</style>",
    "</head>",
    "<body>",
    `<script type="application/json" id="narrator-data">${escapeScriptJson(payload)}</script>`,
    `<script>${bootstrap}</script>`,
    html,
    "</body>",
    "</html>",
  ].join("\n");
}

function WebNarratorIframe({
  html,
  htmlKey,
  viewJson,
  snapshot,
  st,
  validIds,
  rosterNames,
  onSelectMember,
  onJumpToSeq,
  onPrefillComposer,
  onFallbackToPlain,
}: WebNarratorIframeProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [frameHeight, setFrameHeight] = useState(320);

  const srcDoc = useMemo(
    () => buildNarratorSrcDoc(html, viewJson, snapshot, st),
    // Rebuild when template, data, or theme scheme changes
    [html, viewJson, snapshot.head, snapshot.narrator?.name, st.isDark, st.colors.surface0],
  );

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") {
      return;
    }
    const handler = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) {
        return;
      }
      const data = event.data;
      if (!isRecord(data)) {
        return;
      }
      let serializedLen = 0;
      try {
        serializedLen = JSON.stringify(data).length;
      } catch {
        return;
      }
      if (serializedLen > 8192) {
        return;
      }

      if (data.type === "RENDERED") {
        const h = Number(data.height);
        if (Number.isFinite(h) && h > 0) {
          setFrameHeight(Math.max(160, Math.min(2400, Math.ceil(h) + 16)));
        }
      } else if (data.type === "ERROR") {
        onFallbackToPlain(asStr(data.message, 120) || "Narrator HTML error");
      } else if (data.type === "NAVIGATE" && isRecord(data.action)) {
        const actionType = asStr(data.action.type, 30);
        if (actionType === "board_post") {
          const seq = asPosInt(data.action.target);
          if (seq > 0 && (snapshot.head === 0 || seq <= snapshot.head)) {
            onJumpToSeq(seq);
          }
        } else if (actionType === "open_conv") {
          const target = asStr(data.action.target, 60);
          if (target && rosterNames.has(target)) {
            onSelectMember(target);
          }
        }
      } else if (data.type === "FEEDBACK_INTENT") {
        const id = asStr(data.target_id, 40);
        if (ITEM_ID_RE.test(id) && validIds.has(id)) {
          onPrefillComposer(`user feedback on card ${id}: `);
        }
      }
    };
    window.addEventListener("message", handler);
    return () => {
      window.removeEventListener("message", handler);
    };
  }, [
    snapshot.head,
    rosterNames,
    validIds,
    onJumpToSeq,
    onSelectMember,
    onPrefillComposer,
    onFallbackToPlain,
  ]);

  if (Platform.OS !== "web") {
    return null;
  }

  return (
    <View style={[styles.iframeWrap, { borderColor: st.colors.border }]}>
      {createElement("iframe", {
        key: htmlKey,
        ref: iframeRef,
        title: "Narrator overview",
        sandbox: "allow-scripts",
        srcDoc,
        style: {
          width: "100%",
          height: frameHeight,
          border: "0",
          display: "block",
          backgroundColor: "transparent",
        },
      })}
    </View>
  );
}

// ----- Ref pill bar -----

interface RefPillsProps {
  refs: readonly SanitizedRef[];
  theme: PluginTheme;
  st: SwarmTheme;
  onJumpToSeq: (seq: number) => void;
  onSelectMember: (name: string) => void;
}

function RefPills({ refs, st, onJumpToSeq, onSelectMember }: RefPillsProps) {
  if (refs.length === 0) {
    return null;
  }
  return (
    <View style={styles.refsRow}>
      {refs.map((ref, idx) => {
        if (ref.seq) {
          return (
            <Pressable
              key={`seq-${ref.seq}-${idx}`}
              disabled={!ref.verified}
              onPress={() => onJumpToSeq(ref.seq!)}
              style={({ pressed }) => [
                styles.refPill,
                {
                  backgroundColor: pressed ? st.fillStrong : st.fill,
                },
              ]}
            >
              <Text
                style={[
                  styles.refPillText,
                  {
                    color: ref.verified ? st.colors.foreground : st.colors.statusWarning,
                    fontFamily: st.monoFont,
                  },
                ]}
              >
                {`${ref.verified ? "" : "⚠ "}#${ref.seq}`}
              </Text>
            </Pressable>
          );
        }
        if (ref.member) {
          return (
            <Pressable
              key={`mem-${ref.member}-${idx}`}
              disabled={!ref.verified}
              onPress={() => onSelectMember(ref.member!)}
              style={({ pressed }) => [
                styles.refPill,
                {
                  backgroundColor: pressed ? st.fillStrong : st.fill,
                },
              ]}
            >
              <Text
                style={[
                  styles.refPillText,
                  {
                    color: ref.verified ? st.colors.foreground : st.colors.statusWarning,
                  },
                ]}
              >
                {`${ref.verified ? "" : "⚠ "}@${ref.member}`}
              </Text>
            </Pressable>
          );
        }
        return null;
      })}
    </View>
  );
}

// ----- Main OverviewTab -----

export function OverviewTab({
  agentId,
  snapshot,
  theme,
  compact = false,
  onSelectMember,
  onJumpToSeq,
  onPrefillComposer,
}: OverviewTabProps) {
  const st = useSwarmTheme(theme);
  const [useHtmlView, setUseHtmlView] = useState(false);
  const [iframeError, setIframeError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [previewFrame, setPreviewFrame] = useState<{
    frame: SwarmFrame;
    dataUrl: string | null;
  } | null>(null);

  const needsClockTick =
    snapshot.systemAttention.some((item) => item.kind === "stuck" && Boolean(item.since)) ||
    Boolean(snapshot.view?.jsonMtime);

  useEffect(() => {
    if (!needsClockTick) {
      return;
    }
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [needsClockTick]);

  // Reset iframe error when view.html changes
  const htmlKey = snapshot.view?.htmlKey ?? "";
  useEffect(() => {
    setIframeError(null);
  }, [htmlKey]);

  const memberByName = useMemo(() => {
    const map = new Map<string, SwarmMember>();
    for (const m of snapshot.members) {
      map.set(m.name, m);
    }
    return map;
  }, [snapshot.members]);

  const rosterNames = useMemo(
    () => new Set(snapshot.members.map((m) => m.name)),
    [snapshot.members],
  );

  // Latest post lookup per member across loaded + pinned messages
  const latestPostByAgent = useMemo(() => {
    const map = new Map<string, SwarmMessage>();
    const consider = (msg: SwarmMessage) => {
      const existing = map.get(msg.agent);
      if (!existing || msg.seq > existing.seq) {
        map.set(msg.agent, msg);
      }
    };
    for (const msg of snapshot.pinnedMessages) {
      consider(msg);
    }
    for (const msg of snapshot.messages) {
      consider(msg);
    }
    return map;
  }, [snapshot.messages, snapshot.pinnedMessages]);

  const sanitizedView = useMemo(
    () => sanitizeNarratorJson(snapshot.view?.json ?? null, snapshot.head, rosterNames),
    [snapshot.view?.json, snapshot.head, rosterNames],
  );

  // Max board seq per agent across loaded + pinned messages (for waiting_on checks)
  const maxSeqByAgent = useMemo(() => {
    const map = new Map<string, number>();
    for (const [agent, msg] of latestPostByAgent) {
      map.set(agent, msg.seq);
    }
    return map;
  }, [latestPostByAgent]);

  // Swarm completion detection mirroring official hive.js (`closed` / `finished`)
  const swarmClosed = useMemo(() => {
    const team = snapshot.members.filter((m) => !m.roleWorker && !m.narrator);
    const nonCoordTeam = team.filter((m) => m.role !== "coordinator");
    const coordName = team.find((m) => m.role === "coordinator")?.name ?? "coordinator";
    const anyTeamWorking = team.some((m) => m.status === "working");
    if (anyTeamWorking) {
      return false;
    }
    const anyTeamSysAlert = snapshot.systemAttention.some(
      (item) => !isRoleWorkerName(item.member, memberByName),
    );
    if (anyTeamSysAlert) {
      return false;
    }
    let lastTeamPost: SwarmMessage | null = null;
    const source = snapshot.messages.length > 0 ? snapshot.messages : snapshot.pinnedMessages;
    for (const msg of source) {
      if (msg.kind === "control" || isRoleWorkerName(msg.agent, memberByName)) {
        continue;
      }
      if (!lastTeamPost || msg.seq > lastTeamPost.seq) {
        lastTeamPost = msg;
      }
    }
    const allWorkersKilled =
      nonCoordTeam.length > 0 && nonCoordTeam.every((m) => m.status === "killed");
    const coordClosedWithDone =
      Boolean(lastTeamPost) &&
      lastTeamPost!.agent === coordName &&
      isDonePost(lastTeamPost);
    return coordClosedWithDone || allWorkersKilled;
  }, [
    snapshot.members,
    snapshot.systemAttention,
    snapshot.messages,
    snapshot.pinnedMessages,
    memberByName,
  ]);

  const derivePlanTaskState = useCallback(
    (taskKey: string): PlanTaskState => {
      const member = memberByName.get(taskKey);
      const latestPost = latestPostByAgent.get(taskKey);
      if (member?.status === "killed") {
        return "done";
      }
      if (member?.status === "working") {
        return "active";
      }
      if (member?.failure) {
        return "blocked";
      }
      if (!latestPost) {
        return "queued";
      }
      if (swarmClosed || isDonePost(latestPost)) {
        return "done";
      }
      if (
        latestPost.mentions.length > 0 &&
        !latestPost.all &&
        WAITING_ASK_RE.test(latestPost.text)
      ) {
        const target = latestPost.mentions[0];
        if (target && (maxSeqByAgent.get(target) ?? -Infinity) <= latestPost.seq) {
          return "blocked";
        }
      }
      return "review";
    },
    [memberByName, latestPostByAgent, swarmClosed, maxSeqByAgent],
  );

  // Deliverable plan threads (filtering out role workers like monitor/narrator & coordinator)
  const filteredPlanThreads = useMemo(() => {
    const rawThreads = snapshot.plan?.threads ?? [];
    const out: Array<{
      id: string;
      title: string;
      goal?: string;
      tasks: string[];
    }> = [];
    for (const thread of rawThreads) {
      const deliverable = thread.tasks.filter((t) =>
        isDeliverablePlanTask(t, memberByName),
      );
      if (deliverable.length === 0) {
        continue;
      }
      out.push({
        id: thread.id,
        title: thread.title,
        goal: thread.goal,
        tasks: deliverable,
      });
    }
    return out;
  }, [snapshot.plan, memberByName]);

  // Unassigned deliverable tasks from plan.tasks not listed in any thread
  const ungroupedPlanTasks = useMemo(() => {
    const tasks = snapshot.plan?.tasks;
    if (!tasks) {
      return [];
    }
    const inThread = new Set<string>();
    for (const thread of snapshot.plan?.threads ?? []) {
      for (const taskKey of thread.tasks) {
        inThread.add(taskKey);
      }
    }
    return Object.entries(tasks).filter(
      ([key]) => !inThread.has(key) && isDeliverablePlanTask(key, memberByName),
    );
  }, [snapshot.plan, memberByName]);

  const planProgress = useMemo(() => {
    const seen = new Set<string>();
    let total = 0;
    let done = 0;
    const countTask = (key: string) => {
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      total += 1;
      if (derivePlanTaskState(key) === "done") {
        done += 1;
      }
    };
    for (const thread of filteredPlanThreads) {
      for (const taskKey of thread.tasks) {
        countTask(taskKey);
      }
    }
    for (const [taskKey] of ungroupedPlanTasks) {
      countTask(taskKey);
    }
    return { done, total };
  }, [filteredPlanThreads, ungroupedPlanTasks, derivePlanTaskState]);

  const hasPlan = Boolean(
    snapshot.plan &&
      (snapshot.plan.goal?.title ||
        snapshot.plan.goal?.line ||
        filteredPlanThreads.length > 0 ||
        ungroupedPlanTasks.length > 0),
  );
  const hasFrames = snapshot.frames.length > 0;
  const hasSystemAttention = snapshot.systemAttention.length > 0;
  const hasNarratorSection = Boolean(snapshot.view?.exists || snapshot.narrator);
  const hasAnyContent = hasSystemAttention || hasPlan || hasFrames || hasNarratorSection;

  const canUseWebIframe =
    Platform.OS === "web" && Boolean(snapshot.view?.html) && !iframeError;

  const handleFallbackToPlain = useCallback((reason: string) => {
    setUseHtmlView(false);
    setIframeError(reason);
  }, []);

  const handleOpenPreview = useCallback((frame: SwarmFrame, dataUrl: string | null) => {
    setPreviewFrame({ frame, dataUrl });
  }, []);

  // Narrator status & staleness
  const narratorBadge = useMemo<{ label: string; tone: BadgeTone; strike?: boolean } | null>(() => {
    const n = snapshot.narrator;
    if (!n) {
      return null;
    }
    const state = snapshot.narratorState;
    if (state === "working") {
      return { label: "updating", tone: "success" };
    }
    if (state === "waiting") {
      return { label: "watching", tone: "neutral" };
    }
    if (state === "killed") {
      return { label: "stopped", tone: "neutral", strike: true };
    }
    if (state === "paused") {
      return {
        label: `paused: ${n.reason === "quota" ? "quota" : "error"}`,
        tone: "warning",
      };
    }
    return null;
  }, [snapshot.narrator, snapshot.narratorState]);

  const narratorStale = useMemo(() => {
    const n = snapshot.narrator;
    if (!n || !sanitizedView || snapshot.narratorState === "working") {
      return false;
    }
    const read = Math.max(sanitizedView.asOfSeq, n.lastReadSeq);
    const lag = Math.max(0, snapshot.head - read);
    const idle = n.transcriptMtime > 0 ? nowMs - n.transcriptMtime : 0;
    return lag >= 10 || (lag > 0 && idle > 60_000);
  }, [snapshot.narrator, snapshot.narratorState, snapshot.head, sanitizedView, nowMs]);

  const renderPlanTaskRow = (taskKey: string, taskDescription: string | undefined) => {
    const member = memberByName.get(taskKey);
    const latestPost = latestPostByAgent.get(taskKey);
    const status = member?.status ?? "waiting";
    const taskState = derivePlanTaskState(taskKey);
    const isWorkingActivity = Boolean(member && member.status === "working" && member.activity);

    return (
      <View key={taskKey} style={[styles.planTaskRow, { borderTopColor: st.line }]}>
        <View style={styles.planTaskHeader}>
          <Pressable
            onPress={() => onSelectMember(member?.name ?? taskKey)}
            accessibilityRole="button"
            accessibilityLabel={`Inspect ${taskKey}`}
            style={({ pressed }) => [
              styles.planMemberChip,
              { backgroundColor: pressed ? st.fillStrong : st.fill },
            ]}
          >
            {taskState === "done" ? (
              <Icon name="CheckCircle2" size={11} color={st.colors.statusSuccess} />
            ) : (
              <StatusDot status={status} theme={theme} size={7} />
            )}
            <Text
              style={[
                styles.planMemberName,
                { color: status === "killed" ? st.colors.foregroundMuted : st.colors.foreground },
                status === "killed" ? styles.strikethrough : null,
              ]}
              numberOfLines={1}
            >
              {member?.name ?? taskKey}
            </Text>
          </Pressable>

          <View style={styles.planTaskHeaderRight}>
            <Badge
              label={planTaskLabel(taskState)}
              theme={theme}
              tone={planTaskTone(taskState)}
            />
            {latestPost ? (
              <Pressable
                onPress={() => onJumpToSeq(latestPost.seq)}
                style={({ pressed }) => [
                  styles.refPill,
                  { backgroundColor: pressed ? st.fillStrong : st.fill },
                ]}
              >
                <Text
                  style={[
                    styles.refPillText,
                    { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
                  ]}
                >
                  #{latestPost.seq}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {taskDescription ? (
          <Text style={[styles.planTaskDesc, { color: st.colors.foreground }]}>
            {taskDescription}
          </Text>
        ) : null}

        {isWorkingActivity && member ? (
          <View style={styles.planLiveRow}>
            <Icon
              name={member.activityKind === "thinking" ? "Brain" : "Wrench"}
              size={11}
              color={st.colors.statusSuccess}
            />
            <Text
              style={[styles.planLiveText, { color: st.colors.foregroundMuted }]}
              numberOfLines={1}
            >
              {member.activity}
            </Text>
          </View>
        ) : latestPost ? (
          <Text
            style={[styles.planSnippetText, { color: st.faint }]}
            numberOfLines={2}
          >
            {cleanSnippet(latestPost.text)}
          </Text>
        ) : null}
      </View>
    );
  };

  const renderAttentionItem = (item: SwarmSystemAttention) => {
    const isError = item.kind === "error";
    const bg = isError ? st.dangerTint : st.warningTint;
    const toneColor = isError ? st.colors.statusDanger : st.colors.statusWarning;
    const stuckFor =
      item.kind === "stuck" && item.since ? ` for ${formatDuration(nowMs - item.since)}` : "";

    return (
      <View
        key={item.id}
        style={[
          styles.sysItem,
          { backgroundColor: bg, borderLeftColor: toneColor },
        ]}
      >
        <View style={styles.sysItemTop}>
          <Icon
            name={isError ? "AlertCircle" : "AlertTriangle"}
            size={14}
            color={toneColor}
          />
          <View style={styles.sysItemTextWrap}>
            <Text style={[styles.sysItemTitle, { color: st.colors.foreground }]}>
              <Text style={[styles.sysItemKind, { color: toneColor }]}>
                {`${item.kind.toUpperCase()} `}
              </Text>
              {`${item.text}${stuckFor}`}
            </Text>
            {item.detail && item.detail !== item.text ? (
              <Text
                style={[styles.sysItemDetail, { color: st.colors.foregroundMuted }]}
                numberOfLines={2}
              >
                {item.detail}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.sysItemActions}>
          <Pressable
            onPress={() => onSelectMember(item.member)}
            style={({ pressed }) => [
              styles.smallActionBtn,
              { backgroundColor: pressed ? st.fillStrong : st.colors.surface1 },
            ]}
          >
            <Icon name="FileText" size={11} color={st.colors.foreground} />
            <Text style={[styles.smallActionText, { color: st.colors.foreground }]}>Inspect</Text>
          </Pressable>
          <Pressable
            onPress={() =>
              onPrefillComposer(
                `Please check @${item.member} (${item.kind}): ${item.text}`,
              )
            }
            style={({ pressed }) => [
              styles.smallActionBtn,
              { backgroundColor: pressed ? st.fillStrong : st.colors.surface1 },
            ]}
          >
            <Icon name="Send" size={11} color={st.colors.foreground} />
            <Text style={[styles.smallActionText, { color: st.colors.foreground }]}>
              Tell Coordinator
            </Text>
          </Pressable>
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: st.colors.surface0 }]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          compact ? styles.contentCompact : null,
        ]}
      >
        {/* 1. System Attention Strip */}
        {hasSystemAttention ? (
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionEyebrow, { color: st.colors.foregroundMuted }]}>
                SYSTEM ATTENTION
              </Text>
              <Badge
                label={String(snapshot.systemAttention.length)}
                theme={theme}
                tone="warning"
              />
            </View>
            <View style={styles.sysList}>
              {snapshot.systemAttention.map(renderAttentionItem)}
            </View>
          </View>
        ) : null}

        {/* 2. Coordinator Plan Overview */}
        {hasPlan && snapshot.plan ? (
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionEyebrow, { color: st.colors.foregroundMuted }]}>
                SWARM PLAN
              </Text>
              {planProgress.total > 0 ? (
                <Badge
                  label={`${planProgress.done}/${planProgress.total} done`}
                  theme={theme}
                  tone={planProgress.done === planProgress.total ? "success" : "neutral"}
                />
              ) : null}
            </View>

            {snapshot.plan.goal?.title || snapshot.plan.goal?.line ? (
              <View
                style={[
                  styles.goalCard,
                  { backgroundColor: st.colors.surface1, borderColor: st.colors.border },
                ]}
              >
                {snapshot.plan.goal.title ? (
                  <Text style={[styles.goalTitle, { color: st.colors.foreground }]}>
                    {snapshot.plan.goal.title}
                  </Text>
                ) : null}
                {snapshot.plan.goal.line ? (
                  <Text style={[styles.goalLine, { color: st.colors.foregroundMuted }]}>
                    {snapshot.plan.goal.line}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {filteredPlanThreads.map((thread) => {
              const workingInThread = thread.tasks.filter(
                (t) => derivePlanTaskState(t) === "active",
              ).length;
              const doneInThread = thread.tasks.filter(
                (t) => derivePlanTaskState(t) === "done",
              ).length;
              const allThreadDone =
                thread.tasks.length > 0 && doneInThread === thread.tasks.length;
              return (
                <View
                  key={thread.id}
                  style={[
                    styles.threadCard,
                    { backgroundColor: st.colors.surface1, borderColor: st.colors.border },
                  ]}
                >
                  <View style={styles.threadHeader}>
                    <View style={styles.threadHeaderMain}>
                      <Text style={[styles.threadTitle, { color: st.colors.foreground }]}>
                        {thread.title}
                      </Text>
                      {thread.goal ? (
                        <Text
                          style={[styles.threadGoal, { color: st.colors.foregroundMuted }]}
                        >
                          {thread.goal}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.threadBadges}>
                      {workingInThread > 0 ? (
                        <Badge label={`${workingInThread} active`} theme={theme} tone="success" />
                      ) : null}
                      <Badge
                        label={
                          allThreadDone
                            ? `${doneInThread}/${thread.tasks.length} done`
                            : `${doneInThread}/${thread.tasks.length}`
                        }
                        theme={theme}
                        tone={allThreadDone ? "success" : "neutral"}
                      />
                    </View>
                  </View>

                  {thread.tasks.map((taskKey) =>
                    renderPlanTaskRow(taskKey, snapshot.plan?.tasks?.[taskKey]),
                  )}
                </View>
              );
            })}

            {ungroupedPlanTasks.length > 0 ? (() => {
              const doneUngrouped = ungroupedPlanTasks.filter(
                ([key]) => derivePlanTaskState(key) === "done",
              ).length;
              const allUngroupedDone = doneUngrouped === ungroupedPlanTasks.length;
              return (
                <View
                  style={[
                    styles.threadCard,
                    { backgroundColor: st.colors.surface1, borderColor: st.colors.border },
                  ]}
                >
                  <View style={styles.threadHeader}>
                    <Text style={[styles.threadTitle, { color: st.colors.foreground }]}>
                      Assigned Tasks
                    </Text>
                    <Badge
                      label={
                        allUngroupedDone
                          ? `${doneUngrouped}/${ungroupedPlanTasks.length} done`
                          : `${doneUngrouped}/${ungroupedPlanTasks.length}`
                      }
                      theme={theme}
                      tone={allUngroupedDone ? "success" : "neutral"}
                    />
                  </View>
                  {ungroupedPlanTasks.map(([key, desc]) => renderPlanTaskRow(key, desc))}
                </View>
              );
            })() : null}
          </View>
        ) : null}

        {/* 3. Screenshot Timeline */}
        {hasFrames ? (
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionEyebrow, { color: st.colors.foregroundMuted }]}>
                SCREENSHOT TIMELINE
              </Text>
              <Badge label={String(snapshot.frames.length)} theme={theme} />
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.framesStrip}
            >
              {snapshot.frames.map((frame) => (
                <FrameCard
                  key={`${frame.seq}-${frame.path}`}
                  agentId={agentId}
                  frame={frame}
                  theme={theme}
                  st={st}
                  onOpenPreview={handleOpenPreview}
                />
              ))}
            </ScrollView>
          </View>
        ) : null}

        {/* 4. Narrator View */}
        {hasNarratorSection ? (
          <View style={styles.section}>
            <View style={styles.narratorTopBar}>
              <View style={styles.narratorTopLeft}>
                <Text style={[styles.sectionEyebrow, { color: st.colors.foregroundMuted }]}>
                  NARRATOR VIEW
                </Text>
                {snapshot.narrator ? (
                  <Pressable onPress={() => onSelectMember(snapshot.narrator!.name)}>
                    <Text style={[styles.narratorName, { color: st.colors.foreground }]}>
                      ◉ {snapshot.narrator.name}
                    </Text>
                  </Pressable>
                ) : null}
                {narratorBadge ? (
                  <Badge
                    label={narratorBadge.label}
                    theme={theme}
                    tone={narratorBadge.tone}
                    strikethrough={narratorBadge.strike}
                  />
                ) : null}
                {narratorStale ? <Badge label="stale" theme={theme} tone="warning" /> : null}
              </View>

              <View style={styles.narratorTopRight}>
                {snapshot.narrator ? (
                  <Text style={[styles.narratorFresh, { color: st.faint }]}>
                    {`read #${Math.max(sanitizedView?.asOfSeq ?? 0, snapshot.narrator.lastReadSeq)}${
                      snapshot.view?.jsonMtime
                        ? ` · ${formatRelativeTime(snapshot.view.jsonMtime, nowMs)}`
                        : ""
                    }`}
                  </Text>
                ) : null}
                {canUseWebIframe ? (
                  <Pressable
                    onPress={() => setUseHtmlView((prev) => !prev)}
                    style={({ pressed }) => [
                      styles.smallActionBtn,
                      { backgroundColor: pressed ? st.fillStrong : st.fill },
                    ]}
                  >
                    <Text style={[styles.smallActionText, { color: st.colors.foreground }]}>
                      {useHtmlView ? "Plain view" : "Narrator page"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {snapshot.view?.jsonError ? (
              <View style={[styles.noticeBar, { backgroundColor: st.warningTint }]}>
                <Text style={[styles.noticeText, { color: st.colors.statusWarning }]}>
                  {snapshot.view.jsonError === "too_large"
                    ? "view.json exceeds 64 KB cap."
                    : `view.json issue: ${snapshot.view.jsonError}`}
                </Text>
              </View>
            ) : null}

            {iframeError ? (
              <View style={[styles.noticeBar, { backgroundColor: st.fill }]}>
                <Text style={[styles.noticeText, { color: st.colors.foregroundMuted }]}>
                  {`Showing native plain view (narrator page fallback: ${iframeError})`}
                </Text>
              </View>
            ) : null}

            {useHtmlView && canUseWebIframe && snapshot.view?.html ? (
              <WebNarratorIframe
                html={snapshot.view.html}
                htmlKey={snapshot.view.htmlKey}
                viewJson={snapshot.view.json}
                snapshot={snapshot}
                st={st}
                validIds={sanitizedView?.validIds ?? EMPTY_STRING_SET}
                rosterNames={rosterNames}
                onSelectMember={onSelectMember}
                onJumpToSeq={onJumpToSeq}
                onPrefillComposer={onPrefillComposer}
                onFallbackToPlain={handleFallbackToPlain}
              />
            ) : sanitizedView ? (
              <View
                style={[
                  styles.narratorCard,
                  { backgroundColor: st.colors.surface1, borderColor: st.colors.border },
                ]}
              >
                <View style={styles.narratorHeadRow}>
                  {sanitizedView.headline ? (
                    <Text style={[styles.narratorHeadline, { color: st.colors.foreground }]}>
                      {sanitizedView.headline}
                    </Text>
                  ) : null}
                  {sanitizedView.phase ? (
                    <Badge
                      label={
                        sanitizedView.phase.total > 0
                          ? `${sanitizedView.phase.label} · ${sanitizedView.phase.index}/${sanitizedView.phase.total}`
                          : sanitizedView.phase.label
                      }
                      theme={theme}
                      tone="accent"
                    />
                  ) : null}
                </View>

                {sanitizedView.attention.length > 0 ? (
                  <View style={styles.narratorSubSection}>
                    <Text style={[styles.subHeading, { color: st.colors.foregroundMuted }]}>
                      ATTENTION
                    </Text>
                    <View style={styles.subList}>
                      {sanitizedView.attention.map((att) => (
                        <View
                          key={att.id}
                          style={[
                            styles.narratorItemBox,
                            { backgroundColor: st.field, borderColor: st.line },
                          ]}
                        >
                          <View style={styles.narratorItemHead}>
                            <Badge
                              label={att.kind}
                              theme={theme}
                              tone={attentionKindTone(att.kind, att.severity)}
                            />
                            <Text
                              style={[styles.narratorItemTitle, { color: st.colors.foreground }]}
                            >
                              {att.title}
                            </Text>
                            <Pressable
                              onPress={() =>
                                onPrefillComposer(`user feedback on card ${att.id}: `)
                              }
                              accessibilityLabel={`Give feedback on ${att.title}`}
                              style={styles.feedbackIconBtn}
                            >
                              <Icon name="MessageSquare" size={12} color={st.faint} />
                            </Pressable>
                          </View>
                          {att.why ? (
                            <Text
                              style={[
                                styles.narratorItemNote,
                                { color: st.colors.foregroundMuted },
                              ]}
                            >
                              {att.why}
                            </Text>
                          ) : null}
                          <RefPills
                            refs={att.refs}
                            theme={theme}
                            st={st}
                            onJumpToSeq={onJumpToSeq}
                            onSelectMember={onSelectMember}
                          />
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}

                {sanitizedView.workstreams.length > 0 ? (
                  <View style={styles.narratorSubSection}>
                    <Text style={[styles.subHeading, { color: st.colors.foregroundMuted }]}>
                      WORKSTREAMS
                    </Text>
                    <View style={styles.subList}>
                      {sanitizedView.workstreams.map((ws) => {
                        const displayState: WorkstreamState =
                          swarmClosed && ws.state !== "failed" ? "done" : ws.state;
                        const visibleOwners = ws.owners.filter(
                          (o) => !isRoleWorkerName(o, memberByName),
                        );
                        return (
                          <View
                            key={ws.id}
                            style={[
                              styles.narratorItemBox,
                              { backgroundColor: st.field, borderColor: st.line },
                            ]}
                          >
                            <View style={styles.narratorItemHead}>
                              <Badge
                                label={displayState}
                                theme={theme}
                                tone={workstreamTone(displayState)}
                              />
                              <Text
                                style={[styles.narratorItemTitle, { color: st.colors.foreground }]}
                              >
                                {ws.title}
                              </Text>
                            </View>
                            {visibleOwners.length > 0 ? (
                              <View style={styles.ownersRow}>
                                {visibleOwners.map((owner) => {
                                  const member = memberByName.get(owner);
                                  return (
                                    <Pressable
                                      key={owner}
                                      disabled={!member}
                                      onPress={() => member && onSelectMember(member.name)}
                                      style={[
                                        styles.ownerChip,
                                        { backgroundColor: st.fill },
                                      ]}
                                    >
                                      {member ? (
                                        <StatusDot status={member.status} theme={theme} size={6} />
                                      ) : null}
                                      <Text
                                        style={[
                                          styles.ownerChipText,
                                          { color: st.colors.foreground },
                                        ]}
                                      >
                                        @{owner}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            ) : null}
                            {ws.note ? (
                              <Text
                                style={[
                                  styles.narratorItemNote,
                                  { color: st.colors.foregroundMuted },
                                ]}
                              >
                                {ws.note}
                              </Text>
                            ) : null}
                            <RefPills
                              refs={ws.refs}
                              theme={theme}
                              st={st}
                              onJumpToSeq={onJumpToSeq}
                              onSelectMember={onSelectMember}
                            />
                          </View>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {sanitizedView.milestones.length > 0 ? (
                  <View style={styles.narratorSubSection}>
                    <Text style={[styles.subHeading, { color: st.colors.foregroundMuted }]}>
                      MILESTONES
                    </Text>
                    <View style={styles.subList}>
                      {sanitizedView.milestones.map((ms) => (
                        <View key={ms.id} style={styles.bulletRow}>
                          <Icon name="CheckCircle2" size={13} color={st.colors.statusSuccess} />
                          <View style={styles.bulletContent}>
                            <Text style={[styles.bulletText, { color: st.colors.foreground }]}>
                              {ms.text}
                            </Text>
                            <RefPills
                              refs={ms.refs}
                              theme={theme}
                              st={st}
                              onJumpToSeq={onJumpToSeq}
                              onSelectMember={onSelectMember}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}

                {sanitizedView.risks.length > 0 ? (
                  <View style={styles.narratorSubSection}>
                    <Text style={[styles.subHeading, { color: st.colors.foregroundMuted }]}>
                      RISKS
                    </Text>
                    <View style={styles.subList}>
                      {sanitizedView.risks.map((risk) => (
                        <View key={risk.id} style={styles.bulletRow}>
                          <Icon name="AlertTriangle" size={13} color={st.colors.statusWarning} />
                          <View style={styles.bulletContent}>
                            <Text style={[styles.bulletText, { color: st.colors.foreground }]}>
                              {risk.text}
                            </Text>
                            <RefPills
                              refs={risk.refs}
                              theme={theme}
                              st={st}
                              onJumpToSeq={onJumpToSeq}
                              onSelectMember={onSelectMember}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}

                {sanitizedView.feedbackAck ? (
                  <View style={[styles.ackBar, { borderTopColor: st.line }]}>
                    <Text style={[styles.ackText, { color: st.colors.foregroundMuted }]}>
                      {`Last update: “${sanitizedView.feedbackAck.text}”`}
                    </Text>
                    {sanitizedView.feedbackAck.throughSeq > 0 ? (
                      <Pressable
                        onPress={() => onJumpToSeq(sanitizedView.feedbackAck!.throughSeq)}
                        style={[styles.refPill, { backgroundColor: st.fill }]}
                      >
                        <Text
                          style={[
                            styles.refPillText,
                            { color: st.colors.foreground, fontFamily: st.monoFont },
                          ]}
                        >
                          #{sanitizedView.feedbackAck.throughSeq}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : (
              <View style={[styles.noticeBar, { backgroundColor: st.fill }]}>
                <Text style={[styles.noticeText, { color: st.colors.foregroundMuted }]}>
                  {snapshot.narratorState === "killed"
                    ? "The narrator was stopped before publishing an overview."
                    : "The narrator hasn't published an overview yet."}
                </Text>
              </View>
            )}
          </View>
        ) : null}

        {!hasAnyContent ? (
          <EmptyBox
            icon="Layers"
            title="Overview is getting ready"
            body="Plan threads, flagged screenshots, alerts, and narrator updates will appear here as the swarm progresses."
            theme={theme}
          />
        ) : null}

        {/* 5. Footer */}
        <View style={[styles.footer, { borderTopColor: st.line }]}>
          <Text style={[styles.footerText, { color: st.colors.foregroundMuted }]}>
            Want to steer this swarm?
          </Text>
          <Pressable
            onPress={() => onPrefillComposer("Swarm update: ")}
            accessibilityRole="button"
            accessibilityLabel="Message coordinator"
            style={({ pressed }) => [
              styles.footerBtn,
              { backgroundColor: pressed ? st.fillStrong : st.fill },
            ]}
          >
            <Icon name="Send" size={12} color={st.colors.foreground} />
            <Text style={[styles.footerBtnText, { color: st.colors.foreground }]}>
              Message Coordinator
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      {/* Full-size Screenshot Preview Modal */}
      <Modal
        open={previewFrame !== null}
        onOpenChange={(next) => {
          if (!next) {
            setPreviewFrame(null);
          }
        }}
        title={previewFrame?.frame.caption || (previewFrame ? fileBasename(previewFrame.frame.path) : "Screenshot")}
        icon={<Icon name="Image" size={16} color={st.colors.foreground} />}
      >
        <Modal.Content scrollable={false} style={styles.previewModalContent}>
          {previewFrame ? (
            <View style={[styles.previewRoot, { backgroundColor: st.colors.surface0 }]}>
              <View style={[styles.previewImageWrap, { backgroundColor: st.field }]}>
                {previewFrame.dataUrl ? (
                  <Image
                    source={{ uri: previewFrame.dataUrl }}
                    style={styles.previewImage}
                    resizeMode="contain"
                  />
                ) : (
                  <EmptyBox
                    icon="Image"
                    title="Preview unavailable"
                    body={fileBasename(previewFrame.frame.path)}
                    theme={theme}
                  />
                )}
              </View>

              <View
                style={[
                  styles.previewFooter,
                  { backgroundColor: st.colors.surface1, borderTopColor: st.line },
                ]}
              >
                {previewFrame.frame.caption ? (
                  <Text style={[styles.previewCaption, { color: st.colors.foreground }]}>
                    {previewFrame.frame.caption}
                  </Text>
                ) : null}
                <View style={styles.previewMetaRow}>
                  <Pressable
                    onPress={() => {
                      const agent = previewFrame.frame.agent;
                      setPreviewFrame(null);
                      onSelectMember(agent);
                    }}
                    style={[styles.refPill, { backgroundColor: st.fill }]}
                  >
                    <Text style={[styles.refPillText, { color: st.colors.foreground }]}>
                      @{previewFrame.frame.agent}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      const seq = previewFrame.frame.seq;
                      setPreviewFrame(null);
                      onJumpToSeq(seq);
                    }}
                    style={[styles.refPill, { backgroundColor: st.accentTint }]}
                  >
                    <Text
                      style={[
                        styles.refPillText,
                        { color: st.colors.accent, fontFamily: st.monoFont },
                      ]}
                    >
                      #{previewFrame.frame.seq}
                    </Text>
                  </Pressable>
                  <Text style={[styles.previewTime, { color: st.colors.foregroundMuted }]}>
                    {formatClockTime(previewFrame.frame.timeMs ?? previewFrame.frame.time)}
                  </Text>
                </View>
                <Text
                  style={[
                    styles.previewPath,
                    { color: st.faint, fontFamily: st.monoFont },
                  ]}
                  numberOfLines={1}
                >
                  {previewFrame.frame.path}
                </Text>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    width: "100%",
  },
  scroll: {
    flex: 1,
    width: "100%",
  },
  content: {
    width: "100%",
    padding: 14,
    gap: 16,
    paddingBottom: 32,
  },
  contentCompact: {
    padding: 10,
    gap: 12,
  },
  section: {
    width: "100%",
    gap: 8,
  },
  sectionHeaderRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sectionEyebrow: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.6,
  },
  sysList: {
    width: "100%",
    gap: 8,
  },
  sysItem: {
    width: "100%",
    borderLeftWidth: 3,
    borderRadius: 7,
    padding: 10,
    gap: 8,
  },
  sysItemTop: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  sysItemTextWrap: {
    flex: 1,
    gap: 3,
  },
  sysItemTitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  sysItemKind: {
    fontSize: 11,
    fontWeight: "700",
  },
  sysItemDetail: {
    fontSize: 12,
    lineHeight: 16,
  },
  sysItemActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  smallActionBtn: {
    height: 25,
    paddingHorizontal: 9,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  smallActionText: {
    fontSize: 11,
    fontWeight: "500",
  },
  goalCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    gap: 4,
  },
  goalTitle: {
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 20,
  },
  goalLine: {
    fontSize: 13,
    lineHeight: 18,
  },
  threadCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  threadHeader: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  threadHeaderMain: {
    flex: 1,
    gap: 2,
  },
  threadBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  threadTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  threadGoal: {
    fontSize: 12,
    lineHeight: 16,
  },
  planTaskRow: {
    width: "100%",
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 5,
  },
  planTaskHeader: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  planTaskHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  planMemberChip: {
    height: 22,
    paddingHorizontal: 8,
    borderRadius: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  planMemberName: {
    fontSize: 12,
    fontWeight: "600",
  },
  strikethrough: {
    textDecorationLine: "line-through",
  },
  planTaskDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
  planLiveRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  planLiveText: {
    flex: 1,
    fontSize: 12,
  },
  planSnippetText: {
    fontSize: 11,
    lineHeight: 16,
  },
  framesStrip: {
    flexDirection: "row",
    gap: 10,
    paddingVertical: 2,
  },
  frameCard: {
    width: 210,
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  frameThumbWrap: {
    width: "100%",
    height: 120,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  frameThumbImg: {
    width: "100%",
    height: "100%",
  },
  frameThumbFallback: {
    alignItems: "center",
    justifyContent: "center",
    padding: 10,
    gap: 4,
  },
  frameFallbackText: {
    fontSize: 11,
    textAlign: "center",
  },
  frameSeqOverlay: {
    position: "absolute",
    top: 6,
    right: 6,
  },
  frameCardBody: {
    padding: 8,
    gap: 4,
  },
  frameCaption: {
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 16,
  },
  frameMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  frameMetaText: {
    fontSize: 11,
    flexShrink: 1,
  },
  narratorTopBar: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  narratorTopLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  narratorTopRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  narratorName: {
    fontSize: 12,
    fontWeight: "600",
  },
  narratorFresh: {
    fontSize: 11,
  },
  noticeBar: {
    width: "100%",
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 17,
  },
  iframeWrap: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  narratorCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    gap: 12,
  },
  narratorHeadRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  narratorHeadline: {
    flex: 1,
    minWidth: 180,
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
  },
  narratorSubSection: {
    width: "100%",
    gap: 6,
  },
  subHeading: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.5,
  },
  subList: {
    width: "100%",
    gap: 6,
  },
  narratorItemBox: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 7,
    padding: 9,
    gap: 5,
  },
  narratorItemHead: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  narratorItemTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
  },
  feedbackIconBtn: {
    padding: 3,
  },
  narratorItemNote: {
    fontSize: 12,
    lineHeight: 17,
  },
  ownersRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  ownerChip: {
    height: 20,
    paddingHorizontal: 7,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  ownerChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  refsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
    marginTop: 2,
  },
  refPill: {
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  refPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  bulletRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
  },
  bulletContent: {
    flex: 1,
    gap: 3,
  },
  bulletText: {
    fontSize: 12,
    lineHeight: 17,
  },
  ackBar: {
    width: "100%",
    borderTopWidth: 1,
    paddingTop: 8,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  ackText: {
    fontSize: 12,
    flexShrink: 1,
  },
  footer: {
    width: "100%",
    borderTopWidth: 1,
    paddingTop: 12,
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  footerText: {
    fontSize: 12,
  },
  footerBtn: {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  footerBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  previewModalContent: {
    flex: 1,
    width: "100%",
    padding: 0,
  },
  previewRoot: {
    flex: 1,
    width: "100%",
    minHeight: 360,
  },
  previewImageWrap: {
    flex: 1,
    width: "100%",
    minHeight: 260,
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  previewImage: {
    width: "100%",
    height: "100%",
    minHeight: 240,
  },
  previewFooter: {
    width: "100%",
    borderTopWidth: 1,
    padding: 12,
    gap: 6,
  },
  previewCaption: {
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
  },
  previewMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  previewTime: {
    fontSize: 12,
  },
  previewPath: {
    fontSize: 11,
  },
});
