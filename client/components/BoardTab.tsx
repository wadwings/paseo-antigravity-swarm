import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  FlatList,
  Icon,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type FlatList as NativeFlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import type { SwarmMember, SwarmMessage, SwarmSnapshot } from "../../shared/contracts";
import {
  Badge,
  CompactSwitch,
  EmptyBox,
  StatusDot,
  formatClockTime,
  parseBoardTime,
  useSwarmTheme,
  type SwarmTheme,
} from "../theme";

export interface BoardTabProps {
  snapshot: SwarmSnapshot;
  theme: PluginTheme;
  compact?: boolean;
  focusSeq?: { seq: number; nonce: number } | null;
  loadingEarlier?: boolean;
  onLoadEarlier: (fromSeq?: number) => Promise<boolean> | void;
  onSelectMember: (memberName: string) => void;
  onPrefillComposer: (text: string) => void;
}

type MemberFilterMode = "any" | "poster" | "recipient";

interface DecoratedMessage {
  message: SwarmMessage;
  grouped: boolean;
  recipientsChanged: boolean;
  recipients: string[];
  directMentionMe: boolean;
  showUnreadDividerBefore: boolean;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;
const COLLAPSE_CHAR_LIMIT = 600;

function collapseRecipientGroups(
  names: readonly string[],
  roster: readonly SwarmMember[],
): string[] {
  if (names.length === 0) {
    return [];
  }
  const nameSet = new Set(names);
  const groups = new Map<string, string[]>();
  for (const m of roster) {
    const match = /^(.+)-\d+$/.exec(m.name);
    if (!match) {
      continue;
    }
    const prefix = match[1];
    const arr = groups.get(prefix) ?? [];
    arr.push(m.name);
    groups.set(prefix, arr);
  }
  const collapsed = new Set<string>();
  const out: string[] = [];
  for (const n of names) {
    const match = /^(.+)-\d+$/.exec(n);
    const prefix = match?.[1];
    const group = prefix ? groups.get(prefix) : undefined;
    if (group && group.length >= 2 && group.every((g) => nameSet.has(g))) {
      if (!collapsed.has(prefix!)) {
        collapsed.add(prefix!);
        out.push(prefix!);
      }
    } else {
      out.push(n);
    }
  }
  return out;
}

function buildRecipients(message: SwarmMessage, roster: readonly SwarmMember[]): string[] {
  const direct = collapseRecipientGroups(
    message.mentions.filter((n) => n !== message.agent),
    roster,
  ).map((n) => `@${n}`);
  const chans = message.channelMentions.map((c) => `@#${c}`);
  const all = message.all ? ["@all"] : [];
  return [...direct, ...chans, ...all];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function truncateText(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const slice = text.slice(0, limit);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const cut = lastBreak > limit * 0.65 ? slice.slice(0, lastBreak) : slice;
  return `${cut.trimEnd()}…`;
}

type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "mention"; raw: string; target: string | null; isAll: boolean; isChannel: boolean }
  | { kind: "citation"; raw: string; seq: number };

const TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|@#([a-z][a-z0-9-]{0,23})(?![\p{L}\p{N}_-])|@([\p{L}\p{N}_-]+)|#([1-9]\d{0,8})(?![\p{L}\p{N}_-]))/giu;

function tokenizeInline(
  text: string,
  memberByLower: ReadonlyMap<string, string>,
  groupPrefixes: ReadonlySet<string>,
  channelSet: ReadonlySet<string>,
  headSeq: number,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    const full = match[0];
    const start = match.index;
    const prevChar = start > 0 ? text[start - 1] : "";

    // Enforce word boundary before @ or # tokens so emails/URLs aren't split
    if (full.startsWith("@") && prevChar && /[\p{L}\p{N}_-]/u.test(prevChar)) {
      continue;
    }
    if (full.startsWith("#") && prevChar && /[\p{L}\p{N}_&#/-]/u.test(prevChar)) {
      continue;
    }

    if (start > lastIndex) {
      tokens.push({ kind: "text", value: text.slice(lastIndex, start) });
    }

    if (full.startsWith("`") && full.endsWith("`")) {
      tokens.push({ kind: "code", value: full.slice(1, -1) });
    } else if (full.startsWith("**") && full.endsWith("**")) {
      tokens.push({ kind: "bold", value: full.slice(2, -2) });
    } else if (full.startsWith("@#")) {
      const ch = (match[2] ?? "").toLowerCase();
      if (channelSet.has(ch)) {
        tokens.push({ kind: "mention", raw: full, target: null, isAll: false, isChannel: true });
      } else {
        tokens.push({ kind: "text", value: full });
      }
    } else if (full.startsWith("@")) {
      const name = match[3] ?? "";
      const lower = name.toLowerCase();
      if (lower === "all") {
        tokens.push({ kind: "mention", raw: full, target: null, isAll: true, isChannel: false });
      } else if (memberByLower.has(lower)) {
        tokens.push({
          kind: "mention",
          raw: full,
          target: memberByLower.get(lower) ?? null,
          isAll: false,
          isChannel: false,
        });
      } else if (groupPrefixes.has(lower)) {
        tokens.push({ kind: "mention", raw: full, target: null, isAll: false, isChannel: false });
      } else {
        tokens.push({ kind: "text", value: full });
      }
    } else if (full.startsWith("#")) {
      const seq = Number(match[4]);
      if (Number.isInteger(seq) && seq > 0 && (headSeq === 0 || seq <= headSeq)) {
        tokens.push({ kind: "citation", raw: full, seq });
      } else {
        tokens.push({ kind: "text", value: full });
      }
    } else {
      tokens.push({ kind: "text", value: full });
    }

    lastIndex = start + full.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ kind: "text", value: text.slice(lastIndex) });
  }
  return tokens;
}

interface RichMessageBodyProps {
  text: string;
  st: SwarmTheme;
  memberByLower: ReadonlyMap<string, string>;
  groupPrefixes: ReadonlySet<string>;
  channelSet: ReadonlySet<string>;
  headSeq: number;
  onSelectMember: (name: string) => void;
  onJumpToSeq: (seq: number) => void;
}

function RichMessageBody({
  text,
  st,
  memberByLower,
  groupPrefixes,
  channelSet,
  headSeq,
  onSelectMember,
  onJumpToSeq,
}: RichMessageBodyProps) {
  const tokens = useMemo(
    () => tokenizeInline(text, memberByLower, groupPrefixes, channelSet, headSeq),
    [text, memberByLower, groupPrefixes, channelSet, headSeq],
  );

  return (
    <Text selectable style={[styles.msgBodyText, { color: st.colors.foreground }]}>
      {tokens.map((tok, idx) => {
        if (tok.kind === "text") {
          return <Fragment key={idx}>{tok.value}</Fragment>;
        }
        if (tok.kind === "bold") {
          return (
            <Text key={idx} style={styles.inlineBold}>
              {tok.value}
            </Text>
          );
        }
        if (tok.kind === "code") {
          return (
            <Text
              key={idx}
              style={[
                styles.inlineCode,
                {
                  backgroundColor: st.fill,
                  color: st.colors.foreground,
                  fontFamily: st.monoFont,
                },
              ]}
            >
              {` ${tok.value} `}
            </Text>
          );
        }
        if (tok.kind === "mention") {
          const target = tok.target;
          return (
            <Text
              key={idx}
              onPress={target ? () => onSelectMember(target) : undefined}
              style={[
                styles.inlineMention,
                {
                  backgroundColor: tok.isAll || tok.isChannel ? st.accentTint : st.fill,
                  color: tok.isAll || tok.isChannel ? st.colors.accent : st.colors.foreground,
                },
              ]}
            >
              {` ${tok.raw} `}
            </Text>
          );
        }
        return (
          <Text
            key={idx}
            onPress={() => onJumpToSeq(tok.seq)}
            style={[
              styles.inlineCitation,
              {
                backgroundColor: st.accentTint,
                color: st.colors.accent,
                fontFamily: st.monoFont,
              },
            ]}
          >
            {` ${tok.raw} `}
          </Text>
        );
      })}
    </Text>
  );
}

export function BoardTab({
  snapshot,
  theme,
  compact = false,
  focusSeq,
  loadingEarlier = false,
  onLoadEarlier,
  onSelectMember,
  onPrefillComposer,
}: BoardTabProps) {
  const st = useSwarmTheme(theme);
  const toast = useToast();
  const listRef = useRef<NativeFlatList<DecoratedMessage> | null>(null);

  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [channelFilter, setChannelFilter] = useState<string>("");
  const [memberMode, setMemberMode] = useState<MemberFilterMode>("any");
  const [selectedMembers, setSelectedMembers] = useState<ReadonlySet<string>>(() => new Set());
  const [follow, setFollow] = useState(() => !focusSeq);
  const [showLatestBtn, setShowLatestBtn] = useState(false);
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [pendingJumpSeq, setPendingJumpSeq] = useState<number | null>(null);

  const initialScrollDoneRef = useRef(Boolean(focusSeq));
  const lastSeqRef = useRef<number>(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const memberByLower = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of snapshot.members) {
      map.set(m.name.toLowerCase(), m.name);
    }
    return map;
  }, [snapshot.members]);

  const memberByName = useMemo(() => {
    const map = new Map<string, SwarmMember>();
    for (const m of snapshot.members) {
      map.set(m.name, m);
    }
    return map;
  }, [snapshot.members]);

  const groupPrefixes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of snapshot.members) {
      const match = /^(.+)-\d+$/.exec(m.name);
      if (match) {
        const p = match[1].toLowerCase();
        counts.set(p, (counts.get(p) ?? 0) + 1);
      }
    }
    const set = new Set<string>();
    for (const [p, c] of counts) {
      if (c >= 2) {
        set.add(p);
      }
    }
    return set;
  }, [snapshot.members]);

  const channelSet = useMemo(
    () => new Set(snapshot.channels.map((c) => c.toLowerCase())),
    [snapshot.channels],
  );

  const postCountByAgent = useMemo(() => {
    const map = new Map<string, number>();
    const rosterSet = new Set<string>();
    for (const m of snapshot.members) {
      rosterSet.add(m.name);
      map.set(m.name, m.posts);
    }
    for (const msg of snapshot.messages) {
      if (!rosterSet.has(msg.agent)) {
        map.set(msg.agent, (map.get(msg.agent) ?? 0) + 1);
      }
    }
    return map;
  }, [snapshot.members, snapshot.messages]);

  const filterAgents = useMemo(() => {
    const names = new Set<string>();
    const list: { name: string; status: string; posts: number }[] = [];
    for (const m of snapshot.members) {
      names.add(m.name);
      list.push({ name: m.name, status: m.status, posts: m.posts });
    }
    for (const msg of snapshot.messages) {
      if (!names.has(msg.agent)) {
        names.add(msg.agent);
        list.push({
          name: msg.agent,
          status: "waiting",
          posts: postCountByAgent.get(msg.agent) ?? 1,
        });
      }
    }
    return list;
  }, [snapshot.members, snapshot.messages, postCountByAgent]);

  const hasActiveFilter =
    search.trim().length > 0 ||
    channelFilter !== "" ||
    selectedMembers.size > 0;

  const clearFilters = useCallback(() => {
    setSearch("");
    setChannelFilter("");
    setMemberMode("any");
    setSelectedMembers(new Set());
  }, []);

  const toggleMemberChip = useCallback((name: string) => {
    setSelectedMembers((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  }, []);

  const filteredMessages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return snapshot.messages.filter((m) => {
      if (channelFilter) {
        const msgChan = (m.channel ?? "").trim() || "main";
        if (msgChan !== channelFilter) {
          return false;
        }
      }
      if (selectedMembers.size > 0) {
        const matchesPoster = selectedMembers.has(m.agent);
        const matchesRecipient =
          m.all || m.mentions.some((target) => selectedMembers.has(target));
        if (memberMode === "poster" && !matchesPoster) {
          return false;
        }
        if (memberMode === "recipient" && !matchesRecipient) {
          return false;
        }
        if (memberMode === "any" && !matchesPoster && !matchesRecipient) {
          return false;
        }
      }
      if (q) {
        const inText = m.text.toLowerCase().includes(q);
        const inAgent = m.agent.toLowerCase().includes(q);
        const inSeq = `#${m.seq}`.includes(q) || String(m.seq) === q;
        const inChan = (m.channel ?? "").toLowerCase().includes(q);
        if (!inText && !inAgent && !inSeq && !inChan) {
          return false;
        }
      }
      return true;
    });
  }, [snapshot.messages, channelFilter, selectedMembers, memberMode, search]);

  const decoratedMessages = useMemo<DecoratedMessage[]>(() => {
    let unreadMarkerPlaced = false;
    const result: DecoratedMessage[] = [];

    for (let i = 0; i < filteredMessages.length; i += 1) {
      const cur = filteredMessages[i];
      const prev = i > 0 ? filteredMessages[i - 1] : null;
      const recipients = buildRecipients(cur, snapshot.members);
      const prevRecipients = prev ? result[i - 1].recipients : [];

      const showUnreadDividerBefore =
        !unreadMarkerPlaced &&
        snapshot.firstUnreadSeq !== null &&
        cur.seq >= snapshot.firstUnreadSeq &&
        (!snapshot.member || cur.agent !== snapshot.member);
      if (showUnreadDividerBefore) {
        unreadMarkerPlaced = true;
      }

      const curMs = cur.timeMs ?? parseBoardTime(cur.time);
      const prevMs = prev ? (prev.timeMs ?? parseBoardTime(prev.time)) : null;
      const withinWindow =
        curMs !== null && prevMs !== null && Math.abs(curMs - prevMs) <= GROUP_WINDOW_MS;
      const sameChan = (cur.channel ?? "") === (prev?.channel ?? "");
      const isControl = cur.kind === "control" || prev?.kind === "control";
      const grouped =
        prev !== null &&
        !showUnreadDividerBefore &&
        !isControl &&
        prev.agent === cur.agent &&
        sameChan &&
        withinWindow;

      const recipientsChanged = grouped && !arraysEqual(recipients, prevRecipients);
      const directMentionMe =
        snapshot.member !== null && cur.mentions.includes(snapshot.member);

      result.push({
        message: cur,
        grouped,
        recipientsChanged,
        recipients,
        directMentionMe,
        showUnreadDividerBefore,
      });
    }
    return result;
  }, [filteredMessages, snapshot.members, snapshot.firstUnreadSeq, snapshot.member]);

  const triggerHighlight = useCallback((seq: number) => {
    setHighlightedSeq(seq);
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedSeq((cur) => (cur === seq ? null : cur));
      highlightTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
      if (scrollRetryTimerRef.current) {
        clearTimeout(scrollRetryTimerRef.current);
      }
    };
  }, []);

  const scrollToDecoratedIndex = useCallback((index: number, seq: number) => {
    setFollow(false);
    triggerHighlight(seq);
    try {
      listRef.current?.scrollToIndex({ index, viewPosition: 0.35, animated: true });
    } catch {
      // Fallback handled by onScrollToIndexFailed.
    }
  }, [triggerHighlight]);

  const handleJumpToSeq = useCallback(
    (seq: number, deferScroll: boolean = false) => {
      if (!Number.isInteger(seq) || seq <= 0) {
        return;
      }
      initialScrollDoneRef.current = true;
      const inFiltered = decoratedMessages.findIndex((item) => item.message.seq === seq);
      if (inFiltered >= 0) {
        if (deferScroll) {
          setFollow(false);
          setPendingJumpSeq(seq);
        } else {
          setPendingJumpSeq(null);
          scrollToDecoratedIndex(inFiltered, seq);
        }
        return;
      }

      const inLoaded = snapshot.messages.some((m) => m.seq === seq);
      if (inLoaded) {
        // Message is loaded but hidden by active filters — clear filters and jump on next render.
        setFollow(false);
        clearFilters();
        setPendingJumpSeq(seq);
        return;
      }

      if (snapshot.messagesOffset > 0 && (snapshot.head === 0 || seq <= snapshot.head)) {
        setFollow(false);
        setPendingJumpSeq(seq);
        void onLoadEarlier(seq);
        return;
      }

      toast.show(`Post #${seq} was not found`, { variant: "info" });
    },
    [
      decoratedMessages,
      snapshot.messages,
      snapshot.messagesOffset,
      snapshot.head,
      scrollToDecoratedIndex,
      clearFilters,
      onLoadEarlier,
      toast,
    ],
  );

  // External jump trigger (e.g. clicking #seq in OverviewTab)
  useEffect(() => {
    if (focusSeq && focusSeq.seq > 0) {
      handleJumpToSeq(focusSeq.seq, true);
    }
    // Only run when focusSeq object changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSeq]);

  // Resolve pending jump once earlier history loads or filters clear
  useEffect(() => {
    if (pendingJumpSeq === null) {
      return;
    }
    const idx = decoratedMessages.findIndex((item) => item.message.seq === pendingJumpSeq);
    if (idx >= 0) {
      const targetSeq = pendingJumpSeq;
      setPendingJumpSeq(null);
      const timer = setTimeout(() => {
        scrollToDecoratedIndex(idx, targetSeq);
      }, 60);
      return () => clearTimeout(timer);
    }
    const inLoaded = snapshot.messages.some((m) => m.seq === pendingJumpSeq);
    if (!inLoaded && snapshot.messagesOffset === 0 && !loadingEarlier) {
      toast.show(`Post #${pendingJumpSeq} was not found`, { variant: "info" });
      setPendingJumpSeq(null);
    }
    return undefined;
  }, [
    pendingJumpSeq,
    decoratedMessages,
    snapshot.messages,
    snapshot.messagesOffset,
    loadingEarlier,
    scrollToDecoratedIndex,
    toast,
  ]);

  // Initial scroll to newest + auto-scroll when Follow is active and new posts arrive
  const newestSeq =
    decoratedMessages.length > 0 ? decoratedMessages[decoratedMessages.length - 1].message.seq : 0;

  useEffect(() => {
    if (decoratedMessages.length === 0) {
      return;
    }
    if (pendingJumpSeq !== null) {
      return;
    }
    const isNewArrival = newestSeq > lastSeqRef.current;
    lastSeqRef.current = newestSeq;

    if (!initialScrollDoneRef.current) {
      const timer = setTimeout(() => {
        listRef.current?.scrollToEnd({ animated: false });
        initialScrollDoneRef.current = true;
      }, 50);
      return () => clearTimeout(timer);
    }

    if (follow && isNewArrival) {
      const timer = setTimeout(() => {
        listRef.current?.scrollToEnd({ animated: true });
      }, 40);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [decoratedMessages.length, newestSeq, follow, pendingJumpSeq]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const scrollable = contentSize.height > layoutMeasurement.height + 40;
    const nearBottom = distanceFromBottom < 90;
    setShowLatestBtn(scrollable && !nearBottom);
    if (initialScrollDoneRef.current && scrollable && !nearBottom) {
      setFollow(false);
    }
  }, []);

  const handleJumpLatest = useCallback(() => {
    setFollow(true);
    setShowLatestBtn(false);
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const toggleExpandSeq = useCallback((seq: number) => {
    setExpandedSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) {
        next.delete(seq);
      } else {
        next.add(seq);
      }
      return next;
    });
  }, []);

  const handleCopyPost = useCallback(
    (msg: SwarmMessage) => {
      void copyText(msg.text)
        .then(() => toast.show(`Copied #${msg.seq}`, { variant: "success" }))
        .catch(() => toast.error("Failed to copy post"));
    },
    [toast],
  );

  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: false,
      });
      if (scrollRetryTimerRef.current) {
        clearTimeout(scrollRetryTimerRef.current);
      }
      scrollRetryTimerRef.current = setTimeout(() => {
        scrollRetryTimerRef.current = null;
        try {
          listRef.current?.scrollToIndex({
            index: info.index,
            viewPosition: 0.35,
            animated: true,
          });
        } catch {
          // Ignore if list changed while waiting.
        }
      }, 80);
    },
    [],
  );

  const renderMessageRow = useCallback(
    ({ item }: { item: DecoratedMessage }) => {
      const { message, grouped, recipientsChanged, recipients, directMentionMe } = item;
      const isHighlighted = highlightedSeq === message.seq;
      const isLong = message.text.length > COLLAPSE_CHAR_LIMIT;
      const isExpanded = expandedSeqs.has(message.seq);
      const shownText =
        isLong && !isExpanded ? truncateText(message.text, COLLAPSE_CHAR_LIMIT) : message.text;
      const clockLabel = formatClockTime(message.timeMs ?? message.time);
      const authorOnRoster = memberByName.has(message.agent);
      const showChannelBadge = Boolean(message.channel && message.channel !== "main");

      return (
        <View style={styles.rowOuter}>
          {item.showUnreadDividerBefore ? (
            <View style={styles.unreadDivider}>
              <Text style={[styles.unreadDividerText, { color: st.colors.accent }]}>New</Text>
              <View
                style={[styles.unreadDividerLine, { backgroundColor: st.accentBorder }]}
              />
            </View>
          ) : null}

          <View
            style={[
              styles.msgContainer,
              grouped ? styles.msgGrouped : styles.msgFirst,
              directMentionMe
                ? {
                    borderLeftWidth: 2.5,
                    borderLeftColor: st.colors.accent,
                    backgroundColor: st.accentTint,
                    paddingLeft: 10,
                  }
                : null,
              isHighlighted
                ? {
                    backgroundColor: st.accentTint,
                    borderWidth: 1,
                    borderColor: st.accentBorder,
                  }
                : null,
            ]}
          >
            {!grouped ? (
              <View style={styles.msgHeaderRow}>
                <View style={styles.msgHeaderLeft}>
                  <Pressable
                    disabled={!authorOnRoster}
                    onPress={() => onSelectMember(message.agent)}
                  >
                    <Text
                      style={[styles.msgAuthor, { color: st.colors.foreground }]}
                      numberOfLines={1}
                    >
                      {message.agent}
                    </Text>
                  </Pressable>
                  {showChannelBadge && message.channel ? (
                    <Pressable onPress={() => setChannelFilter(message.channel ?? "")}>
                      <Badge label={`#${message.channel}`} theme={theme} tone="accent" mono />
                    </Pressable>
                  ) : null}
                  {recipients.length > 0 ? (
                    <Text
                      style={[styles.msgRecipients, { color: st.colors.foregroundMuted }]}
                      numberOfLines={1}
                    >
                      {`→ ${recipients.join(" ")}`}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.msgHeaderRight}>
                  <Badge label={`#${message.seq}`} theme={theme} mono />
                  {clockLabel ? (
                    <Text style={[styles.msgTime, { color: st.faint }]}>{clockLabel}</Text>
                  ) : null}
                </View>
              </View>
            ) : (
              <View style={styles.msgContinuationHeader}>
                <View style={styles.msgHeaderLeft}>
                  {recipientsChanged && recipients.length > 0 ? (
                    <Text
                      style={[styles.msgRecipients, { color: st.colors.foregroundMuted }]}
                      numberOfLines={1}
                    >
                      {`→ ${recipients.join(" ")}`}
                    </Text>
                  ) : null}
                </View>
                <Text style={[styles.msgContinuationMeta, { color: st.faint, fontFamily: st.monoFont }]}>
                  {`#${message.seq}${clockLabel ? ` · ${clockLabel}` : ""}`}
                </Text>
              </View>
            )}

            <RichMessageBody
              text={shownText}
              st={st}
              memberByLower={memberByLower}
              groupPrefixes={groupPrefixes}
              channelSet={channelSet}
              headSeq={snapshot.head}
              onSelectMember={onSelectMember}
              onJumpToSeq={handleJumpToSeq}
            />

            <View style={styles.msgFooterRow}>
              {isLong ? (
                <Pressable
                  onPress={() => toggleExpandSeq(message.seq)}
                  style={styles.msgFooterBtn}
                >
                  <Text style={[styles.msgMoreText, { color: st.colors.accent }]}>
                    {isExpanded ? "Show less" : "Show more"}
                  </Text>
                </Pressable>
              ) : null}

              <View style={styles.msgFooterSpacer} />

              <Pressable
                onPress={() => handleCopyPost(message)}
                accessibilityRole="button"
                accessibilityLabel={`Copy message #${message.seq}`}
                style={({ pressed }) => [
                  styles.subtleAction,
                  pressed ? { backgroundColor: st.fill } : null,
                ]}
              >
                <Icon name="Copy" size={11} color={st.faint} />
                <Text style={[styles.subtleActionText, { color: st.faint }]}>Copy</Text>
              </Pressable>

              <Pressable
                onPress={() => onPrefillComposer(`Re #${message.seq} (@${message.agent}): `)}
                accessibilityRole="button"
                accessibilityLabel={`Reply to message #${message.seq} via coordinator`}
                style={({ pressed }) => [
                  styles.subtleAction,
                  pressed ? { backgroundColor: st.fill } : null,
                ]}
              >
                <Icon name="MessageSquare" size={11} color={st.faint} />
                <Text style={[styles.subtleActionText, { color: st.faint }]}>Reply</Text>
              </Pressable>
            </View>
          </View>
        </View>
      );
    },
    [
      highlightedSeq,
      expandedSeqs,
      memberByName,
      st,
      theme,
      memberByLower,
      groupPrefixes,
      channelSet,
      snapshot.head,
      onSelectMember,
      handleJumpToSeq,
      toggleExpandSeq,
      handleCopyPost,
      onPrefillComposer,
    ],
  );

  const channelsList = useMemo(() => {
    if (snapshot.channels.length === 0) {
      return [];
    }
    const unique = new Set<string>(["main", ...snapshot.channels]);
    return Array.from(unique);
  }, [snapshot.channels]);

  return (
    <View style={[styles.container, { backgroundColor: st.colors.surface0 }]}>
      <View style={[styles.stickyBar, { borderBottomColor: st.line, backgroundColor: st.colors.surface0 }]}>
        <View style={styles.searchRow}>
          <View style={[styles.searchField, { backgroundColor: st.field, borderColor: st.line }]}>
            <Icon name="Search" size={14} color={st.colors.foregroundMuted} />
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="Search board posts, @members, #seq…"
              placeholderTextColor={st.faint}
              style={[styles.searchInput, { color: st.colors.foreground }]}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {search.length > 0 ? (
              <Pressable
                onPress={() => setSearch("")}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                style={styles.clearIconBtn}
              >
                <Icon name="X" size={13} color={st.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          <Pressable
            onPress={() => setFiltersOpen((prev) => !prev)}
            accessibilityRole="button"
            accessibilityLabel="Toggle filters"
            style={({ pressed }) => [
              styles.filterToggleBtn,
              {
                backgroundColor: filtersOpen || pressed ? st.fill : "transparent",
                borderColor: filtersOpen ? st.colors.border : st.line,
              },
            ]}
          >
            <Icon
              name="SlidersHorizontal"
              size={14}
              color={filtersOpen || hasActiveFilter ? st.colors.foreground : st.colors.foregroundMuted}
            />
            {hasActiveFilter ? (
              <View style={[styles.filterActiveDot, { backgroundColor: st.colors.accent }]} />
            ) : null}
          </Pressable>
        </View>

        {filtersOpen ? (
          <View style={[styles.filterPanel, { borderTopColor: st.line }]}>
            {channelsList.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                <Pressable
                  onPress={() => setChannelFilter("")}
                  style={[
                    styles.pillChip,
                    {
                      backgroundColor: channelFilter === "" ? st.fillStrong : "transparent",
                      borderColor: channelFilter === "" ? st.colors.border : st.line,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.pillChipText,
                      {
                        color:
                          channelFilter === ""
                            ? st.colors.foreground
                            : st.colors.foregroundMuted,
                      },
                    ]}
                  >
                    All channels
                  </Text>
                </Pressable>
                {channelsList.map((ch) => {
                  const active = channelFilter === ch;
                  return (
                    <Pressable
                      key={ch}
                      onPress={() => setChannelFilter(active ? "" : ch)}
                      style={[
                        styles.pillChip,
                        {
                          backgroundColor: active ? st.accentTint : "transparent",
                          borderColor: active ? st.accentBorder : st.line,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.pillChipText,
                          {
                            color: active ? st.colors.accent : st.colors.foregroundMuted,
                            fontFamily: st.monoFont,
                          },
                        ]}
                      >
                        #{ch}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}

            <View style={styles.filterControlsRow}>
              <View style={[styles.modeSegment, { backgroundColor: st.fill }]}>
                {(
                  [
                    ["any", "Any"],
                    ["poster", "From"],
                    ["recipient", "Mentions"],
                  ] as const
                ).map(([mode, label]) => {
                  const active = memberMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      onPress={() => setMemberMode(mode)}
                      style={[
                        styles.modeBtn,
                        active ? { backgroundColor: st.colors.surface0 } : null,
                      ]}
                    >
                      <Text
                        style={[
                          styles.modeBtnText,
                          {
                            color: active ? st.colors.foreground : st.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={styles.filterControlsRight}>
                <CompactSwitch
                  value={follow}
                  onValueChange={(next) => {
                    setFollow(next);
                    if (next) {
                      setShowLatestBtn(false);
                      listRef.current?.scrollToEnd({ animated: true });
                    }
                  }}
                  label="Follow"
                  theme={theme}
                />

                {hasActiveFilter ? (
                  <Pressable
                    onPress={clearFilters}
                    style={({ pressed }) => [
                      styles.clearFiltersBtn,
                      { backgroundColor: pressed ? st.fillStrong : st.fill },
                    ]}
                  >
                    <Text style={[styles.clearFiltersText, { color: st.colors.foreground }]}>
                      Clear filters
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {filterAgents.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                {filterAgents.map((agent) => {
                  const selected = selectedMembers.has(agent.name);
                  const dimmed = selectedMembers.size > 0 && !selected;
                  return (
                    <Pressable
                      key={agent.name}
                      onPress={() => toggleMemberChip(agent.name)}
                      style={[
                        styles.memberChip,
                        {
                          backgroundColor: selected
                            ? st.accentTint
                            : dimmed
                              ? "transparent"
                              : st.fill,
                          borderColor: selected ? st.accentBorder : st.line,
                        },
                      ]}
                    >
                      <StatusDot status={agent.status} theme={theme} size={6} />
                      <Text
                        style={[
                          styles.memberChipText,
                          {
                            color: selected
                              ? st.colors.accent
                              : dimmed
                                ? st.faint
                                : st.colors.foreground,
                          },
                        ]}
                      >
                        {agent.name}
                      </Text>
                      <Text style={[styles.memberChipCount, { color: st.faint }]}>
                        {agent.posts}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
          </View>
        ) : null}
      </View>

      <View style={styles.feedWrap}>
        {decoratedMessages.length === 0 ? (
          <EmptyBox
            icon="MessageSquare"
            title={hasActiveFilter ? "No matching posts" : "No board messages yet"}
            body={
              hasActiveFilter
                ? "Try adjusting your search query or active member/channel filters."
                : "Posts from the coordinator and workers will appear here in real time."
            }
            theme={theme}
            action={hasActiveFilter ? { label: "Clear filters", onPress: clearFilters } : undefined}
          />
        ) : (
          <FlatList
            ref={listRef}
            data={decoratedMessages}
            keyExtractor={(item) => String(item.message.seq)}
            renderItem={renderMessageRow}
            contentContainerStyle={[
              styles.feedContent,
              compact ? styles.feedContentCompact : null,
            ]}
            onScroll={handleScroll}
            scrollEventThrottle={120}
            onScrollToIndexFailed={handleScrollToIndexFailed}
            ListHeaderComponent={
              snapshot.messagesOffset > 0 ? (
                <View style={styles.earlierWrap}>
                  <Pressable
                    disabled={loadingEarlier}
                    onPress={() => void onLoadEarlier()}
                    style={({ pressed }) => [
                      styles.earlierBtn,
                      { backgroundColor: pressed ? st.fillStrong : st.fill },
                    ]}
                  >
                    {loadingEarlier ? (
                      <ActivityIndicator size="small" color={st.colors.foregroundMuted} />
                    ) : (
                      <Icon name="ArrowUp" size={12} color={st.colors.foreground} />
                    )}
                    <Text style={[styles.earlierBtnText, { color: st.colors.foreground }]}>
                      {loadingEarlier
                        ? "Loading earlier posts…"
                        : `Load earlier posts (${snapshot.messagesOffset} more)`}
                    </Text>
                  </Pressable>
                </View>
              ) : null
            }
          />
        )}

        {showLatestBtn ? (
          <Pressable
            onPress={handleJumpLatest}
            accessibilityRole="button"
            accessibilityLabel="Jump to latest post"
            style={({ pressed }) => [
              styles.latestFab,
              {
                backgroundColor: pressed ? st.colors.surface2 : st.colors.surface1,
                borderColor: st.colors.border,
              },
            ]}
          >
            <Icon name="ArrowDown" size={13} color={st.colors.foreground} />
            <Text style={[styles.latestFabText, { color: st.colors.foreground }]}>Latest</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    width: "100%",
  },
  stickyBar: {
    width: "100%",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  searchRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchField: {
    flex: 1,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
  },
  clearIconBtn: {
    padding: 2,
  },
  filterToggleBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  filterActiveDot: {
    position: "absolute",
    top: 5,
    right: 5,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  filterPanel: {
    width: "100%",
    paddingTop: 8,
    borderTopWidth: 1,
    gap: 8,
  },
  filterControlsRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  filterControlsRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  modeSegment: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 7,
    gap: 2,
  },
  modeBtn: {
    height: 22,
    paddingHorizontal: 8,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  modeBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  clearFiltersBtn: {
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  clearFiltersText: {
    fontSize: 11,
    fontWeight: "500",
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  pillChip: {
    height: 24,
    paddingHorizontal: 9,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  pillChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  memberChip: {
    height: 25,
    paddingHorizontal: 9,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  memberChipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  memberChipCount: {
    fontSize: 11,
  },
  feedWrap: {
    flex: 1,
    width: "100%",
    position: "relative",
  },
  feedContent: {
    width: "100%",
    paddingHorizontal: 14,
    paddingVertical: 12,
    paddingBottom: 48,
  },
  feedContentCompact: {
    paddingHorizontal: 10,
  },
  earlierWrap: {
    width: "100%",
    alignItems: "center",
    marginBottom: 12,
  },
  earlierBtn: {
    height: 28,
    paddingHorizontal: 12,
    borderRadius: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  earlierBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  rowOuter: {
    width: "100%",
  },
  unreadDivider: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 14,
    marginBottom: 8,
  },
  unreadDividerText: {
    fontSize: 11,
    fontWeight: "600",
  },
  unreadDividerLine: {
    flex: 1,
    height: 1,
  },
  msgContainer: {
    width: "100%",
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  msgFirst: {
    marginTop: 10,
  },
  msgGrouped: {
    marginTop: 2,
  },
  msgHeaderRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  msgContinuationHeader: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  msgHeaderLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
  },
  msgHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  msgAuthor: {
    fontSize: 13,
    fontWeight: "600",
  },
  msgRecipients: {
    fontSize: 12,
    flexShrink: 1,
  },
  msgTime: {
    fontSize: 11,
  },
  msgContinuationMeta: {
    fontSize: 10,
    flexShrink: 0,
  },
  msgBodyText: {
    fontSize: 13,
    lineHeight: 20,
  },
  inlineBold: {
    fontWeight: "600",
  },
  inlineCode: {
    fontSize: 12,
    borderRadius: 4,
  },
  inlineMention: {
    fontWeight: "600",
    borderRadius: 4,
  },
  inlineCitation: {
    fontSize: 12,
    fontWeight: "600",
    borderRadius: 4,
  },
  msgFooterRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginTop: 2,
  },
  msgFooterSpacer: {
    flex: 1,
  },
  msgFooterBtn: {
    paddingVertical: 2,
    paddingRight: 6,
  },
  msgMoreText: {
    fontSize: 12,
    fontWeight: "500",
  },
  subtleAction: {
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 5,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  subtleActionText: {
    fontSize: 11,
    fontWeight: "500",
  },
  latestFab: {
    position: "absolute",
    right: 16,
    bottom: 16,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: 15,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  latestFabText: {
    fontSize: 12,
    fontWeight: "500",
  },
});
