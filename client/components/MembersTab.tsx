import { useMemo, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SwarmMember, SwarmSnapshot } from "../../shared/contracts";
import {
  Badge,
  CompactSwitch,
  EmptyBox,
  StatusDot,
  formatRelativeTime,
  useSwarmTheme,
} from "../theme";

export interface MembersTabProps {
  snapshot: SwarmSnapshot;
  theme: PluginTheme;
  compact?: boolean;
  onSelectMember: (memberName: string) => void;
  onPrefillComposer: (text: string) => void;
}

const STATUS_ORDER: Record<string, number> = {
  working: 0,
  waiting: 1,
  killed: 2,
};

function compareMembers(a: SwarmMember, b: SwarmMember): number {
  const rankA = STATUS_ORDER[a.status] ?? 3;
  const rankB = STATUS_ORDER[b.status] ?? 3;
  if (rankA !== rankB) {
    return rankA - rankB;
  }
  const coordA = a.role === "coordinator" ? 0 : 1;
  const coordB = b.role === "coordinator" ? 0 : 1;
  if (coordA !== coordB) {
    return coordA - coordB;
  }
  return a.name.localeCompare(b.name);
}

function formatStatusWithWake(member: SwarmMember): string {
  if (member.status === "working") {
    return "Active";
  }
  if (member.status === "killed") {
    return "Killed";
  }
  const wake = member.wakeMode.trim().toLowerCase();
  if (wake === "mentions" || wake === "mentions_only") {
    return "Waiting · @mentions";
  }
  if (wake === "any" || wake === "all") {
    return "Waiting · any post";
  }
  if (wake) {
    return `Waiting · ${member.wakeMode}`;
  }
  return "Waiting";
}

function formatShortModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return "";
  }
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function pluralize(count: number, singular: string, plural: string = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function MembersTab({
  snapshot,
  theme,
  compact = false,
  onSelectMember,
  onPrefillComposer,
}: MembersTabProps) {
  const st = useSwarmTheme(theme);
  const [showKilled, setShowKilled] = useState(false);

  const sortedMembers = useMemo(
    () => [...snapshot.members].sort(compareMembers),
    [snapshot.members],
  );

  const killedCount = useMemo(
    () => sortedMembers.filter((m) => m.status === "killed").length,
    [sortedMembers],
  );

  const visibleMembers = useMemo(
    () => (showKilled ? sortedMembers : sortedMembers.filter((m) => m.status !== "killed")),
    [sortedMembers, showKilled],
  );

  const activeTotal = useMemo(
    () => sortedMembers.filter((m) => m.status === "working").length,
    [sortedMembers],
  );
  const waitingTotal = useMemo(
    () => sortedMembers.filter((m) => m.status === "waiting").length,
    [sortedMembers],
  );

  const summaryParts = [
    `${activeTotal} active`,
    `${waitingTotal} waiting`,
    ...(killedCount > 0 ? [`${killedCount} killed`] : []),
  ];

  return (
    <View style={[styles.container, { backgroundColor: st.colors.surface0 }]}>
      <View style={[styles.toolbar, { borderBottomColor: st.line }]}>
        <Text
          style={[styles.toolbarMeta, { color: st.colors.foregroundMuted }]}
          numberOfLines={1}
        >
          {summaryParts.join(" · ")}
        </Text>
        {killedCount > 0 ? (
          <CompactSwitch
            value={showKilled}
            onValueChange={setShowKilled}
            label={`Show killed (${killedCount})`}
            theme={theme}
          />
        ) : null}
      </View>

      {visibleMembers.length === 0 ? (
        <EmptyBox
          icon="Users"
          title={killedCount > 0 ? "All members are killed" : "No members yet"}
          body={
            killedCount > 0
              ? "Toggle Show killed to inspect finished or removed workers."
              : "Members appear here as the coordinator adds workers to the swarm."
          }
          theme={theme}
          action={
            killedCount > 0
              ? { label: `Show killed (${killedCount})`, onPress: () => setShowKilled(true) }
              : undefined
          }
        />
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.listContent, compact ? styles.listContentCompact : null]}
        >
          {visibleMembers.map((member) => {
            const isYou = snapshot.member !== null && snapshot.member === member.name;
            const isKilled = member.status === "killed";
            const shortModel = formatShortModel(member.model);
            const showRoleBadge =
              member.role === "coordinator" ||
              member.role === "monitor" ||
              member.role === "narrator" ||
              (member.role !== "" && member.role !== "worker");
            const showWorkspaceBadge =
              Boolean(member.workspaceMode) && member.workspaceMode !== "inherit";
            const lastPostRel = formatRelativeTime(member.lastPostTime);

            return (
              <View
                key={member.name}
                style={[
                  styles.card,
                  {
                    backgroundColor: st.colors.surface1,
                    borderColor: isYou ? st.accentBorder : st.colors.border,
                    opacity: isKilled ? 0.72 : 1,
                  },
                ]}
              >
                <View style={[styles.topRow, compact ? styles.topRowCompact : null]}>
                  <View style={styles.identityWrap}>
                    <StatusDot status={member.status} theme={theme} size={8} />
                    <Text
                      style={[
                        styles.memberName,
                        { color: isKilled ? st.colors.foregroundMuted : st.colors.foreground },
                        isKilled ? styles.strikethrough : null,
                      ]}
                      numberOfLines={1}
                    >
                      {member.name}
                    </Text>
                    {isYou ? <Badge label="you" theme={theme} tone="accent" /> : null}
                    {showRoleBadge ? (
                      <Badge
                        label={member.role}
                        theme={theme}
                        tone={member.role === "coordinator" ? "accent" : "neutral"}
                      />
                    ) : null}
                    {shortModel ? (
                      <Badge label={shortModel} theme={theme} tone="neutral" mono />
                    ) : null}
                    {showWorkspaceBadge && member.workspaceMode ? (
                      <Badge label={member.workspaceMode} theme={theme} tone="neutral" mono />
                    ) : null}
                  </View>

                  <View style={styles.actionsRow}>
                    <Pressable
                      onPress={() => onSelectMember(member.name)}
                      accessibilityRole="button"
                      accessibilityLabel={`Open transcript for ${member.name}`}
                      style={({ pressed }) => [
                        styles.actionBtn,
                        {
                          backgroundColor: pressed ? st.fillStrong : st.fill,
                        },
                      ]}
                    >
                      <Icon name="FileText" size={12} color={st.colors.foreground} />
                      <Text style={[styles.actionBtnText, { color: st.colors.foreground }]}>
                        Transcript
                      </Text>
                    </Pressable>

                    <Pressable
                      onPress={() => onPrefillComposer(`@${member.name} `)}
                      accessibilityRole="button"
                      accessibilityLabel={`Mention ${member.name} in coordinator chat`}
                      style={({ pressed }) => [
                        styles.actionBtn,
                        {
                          backgroundColor: pressed ? st.fillStrong : "transparent",
                          borderWidth: 1,
                          borderColor: st.line,
                        },
                      ]}
                    >
                      <Text style={[styles.actionBtnText, { color: st.colors.foregroundMuted }]}>
                        @Mention
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <View style={styles.statsRow}>
                  <Text style={[styles.statText, { color: st.colors.foregroundMuted }]}>
                    {formatStatusWithWake(member)}
                  </Text>
                  <Text style={[styles.statDot, { color: st.faint }]}>·</Text>
                  <Text style={[styles.statText, { color: st.colors.foregroundMuted }]}>
                    {pluralize(member.steps, "step")}
                  </Text>
                  <Text style={[styles.statDot, { color: st.faint }]}>·</Text>
                  <Text style={[styles.statText, { color: st.colors.foregroundMuted }]}>
                    {pluralize(member.posts, "post")}
                  </Text>
                  {lastPostRel ? (
                    <>
                      <Text style={[styles.statDot, { color: st.faint }]}>·</Text>
                      <Text style={[styles.statText, { color: st.colors.foregroundMuted }]}>
                        last {lastPostRel}
                      </Text>
                    </>
                  ) : null}
                  {member.unread > 0 ? (
                    <Badge
                      label={`${member.unread} unread`}
                      theme={theme}
                      tone="accent"
                    />
                  ) : null}
                </View>

                {member.status === "working" && member.activity ? (
                  <View style={[styles.activityStrip, { backgroundColor: st.fill }]}>
                    <Icon
                      name={
                        member.activityKind === "thinking"
                          ? "Brain"
                          : member.activityKind === "tool"
                            ? "Wrench"
                            : "Activity"
                      }
                      size={12}
                      color={st.colors.statusSuccess}
                    />
                    <Text
                      style={[styles.activityText, { color: st.colors.foreground }]}
                      numberOfLines={2}
                    >
                      {member.activity}
                    </Text>
                  </View>
                ) : null}

                {member.failure ? (
                  <View
                    style={[
                      styles.callout,
                      {
                        backgroundColor:
                          member.failure.kind === "quota" ? st.warningTint : st.dangerTint,
                        borderLeftColor:
                          member.failure.kind === "quota"
                            ? st.colors.statusWarning
                            : st.colors.statusDanger,
                      },
                    ]}
                  >
                    <Icon
                      name={member.failure.kind === "quota" ? "AlertTriangle" : "AlertCircle"}
                      size={13}
                      color={
                        member.failure.kind === "quota"
                          ? st.colors.statusWarning
                          : st.colors.statusDanger
                      }
                    />
                    <View style={styles.calloutBody}>
                      <Text
                        style={[
                          styles.calloutTitle,
                          {
                            color:
                              member.failure.kind === "quota"
                                ? st.colors.statusWarning
                                : st.colors.statusDanger,
                          },
                        ]}
                      >
                        {member.failure.kind === "quota" ? "Quota exhausted" : "Error"}
                      </Text>
                      <Text
                        style={[styles.calloutText, { color: st.colors.foreground }]}
                        numberOfLines={3}
                      >
                        {member.failure.text}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {member.replyAsk ? (
                  <View
                    style={[
                      styles.callout,
                      {
                        backgroundColor: st.accentTint,
                        borderLeftColor: st.colors.accent,
                      },
                    ]}
                  >
                    <Icon name="MessageSquare" size={13} color={st.colors.accent} />
                    <View style={styles.calloutBody}>
                      <Text style={[styles.calloutTitle, { color: st.colors.accent }]}>
                        Needs input
                      </Text>
                      <Text
                        style={[styles.calloutText, { color: st.colors.foreground }]}
                        numberOfLines={3}
                      >
                        {member.replyAsk}
                      </Text>
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    width: "100%",
  },
  toolbar: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  toolbarMeta: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  scroll: {
    flex: 1,
    width: "100%",
  },
  listContent: {
    width: "100%",
    padding: 14,
    gap: 10,
    paddingBottom: 28,
  },
  listContentCompact: {
    padding: 10,
    gap: 8,
  },
  card: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    gap: 8,
  },
  topRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  topRowCompact: {
    gap: 8,
  },
  identityWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
    minWidth: 160,
  },
  memberName: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  strikethrough: {
    textDecorationLine: "line-through",
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  actionBtn: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  actionBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  statsRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  statText: {
    fontSize: 12,
  },
  statDot: {
    fontSize: 12,
  },
  activityStrip: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 6,
  },
  activityText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  callout: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    borderLeftWidth: 2.5,
  },
  calloutBody: {
    flex: 1,
    gap: 2,
  },
  calloutTitle: {
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  calloutText: {
    fontSize: 12,
    lineHeight: 17,
  },
});
