import { useEffect } from "react";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text } from "react-native";
import {
  DEFAULT_SWARM_SETTINGS,
  SWARM_SETTINGS,
  type SwarmPanelLocation,
  type SwarmPollInterval,
  type SwarmSettings,
} from "../shared/settings";
import { updateCachedSwarmSettings } from "./chrome";

const PANEL_LOCATION_OPTIONS: readonly { label: string; value: SwarmPanelLocation }[] = [
  { value: "explorer", label: "Explorer (Side panel)" },
  { value: "workspace", label: "Workspace (Main tab)" },
];

const POLL_INTERVAL_OPTIONS: readonly { label: string; value: SwarmPollInterval }[] = [
  { value: "1000", label: "1 second (Fast)" },
  { value: "2000", label: "2 seconds (Balanced)" },
  { value: "5000", label: "5 seconds (Low overhead)" },
];

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(SWARM_SETTINGS);
  const toast = useToast();

  const readyValues = settings.status === "ready" ? settings.values : null;

  useEffect(() => {
    if (readyValues) {
      updateCachedSwarmSettings(readyValues);
    }
  }, [readyValues]);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
          {settings.error}
        </Text>
        <SettingsCard>
          <SettingsAction
            label="Could not load Swarm settings"
            hint="Check host connectivity and try reloading."
            actionLabel="Retry"
            onPress={() => {
              void settings.reload();
            }}
          />
        </SettingsCard>
      </ScrollView>
    );
  }

  if (settings.status === "invalid") {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
          {settings.error}
        </Text>
        <SettingsCard>
          <SettingsAction
            label="Settings document is invalid"
            hint="Reset Antigravity Swarm preferences back to safe defaults."
            actionLabel="Reset defaults"
            disabled={settings.saving}
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  updateCachedSwarmSettings(DEFAULT_SWARM_SETTINGS);
                  toast.show("Swarm settings reset to defaults", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </ScrollView>
    );
  }

  const values = settings.values;

  const savePatch = (patch: Partial<SwarmSettings>) => {
    const next: SwarmSettings = {
      defaultPanelLocation: patch.defaultPanelLocation ?? values.defaultPanelLocation,
      showHeaderButton: patch.showHeaderButton ?? values.showHeaderButton,
      showComposerPill: patch.showComposerPill ?? values.showComposerPill,
      showWorkspaceBadge: patch.showWorkspaceBadge ?? values.showWorkspaceBadge,
      showGraphTab: patch.showGraphTab ?? values.showGraphTab,
      showRawTab: patch.showRawTab ?? values.showRawTab,
      pollIntervalMs: patch.pollIntervalMs ?? values.pollIntervalMs,
    };
    updateCachedSwarmSettings(next);
    void settings.save(next, settings.revision).then((ok) => {
      if (!ok) {
        toast.error("Failed to save Swarm settings");
      }
    });
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <SettingsSection title="Panel & Refresh">
        <SettingsCard>
          <SettingsSelect
            label="Default panel location"
            hint="Choose where the Swarm Board opens from header buttons, composer pills, and commands."
            value={values.defaultPanelLocation}
            options={PANEL_LOCATION_OPTIONS}
            disabled={settings.saving}
            error={settings.saveError}
            onValueChange={(value) => savePatch({ defaultPanelLocation: value })}
          />
          <SettingsSelect
            label="Fallback poll interval"
            hint="Live file watchers push updates immediately; this interval serves as a safety net for member transcripts and status."
            value={values.pollIntervalMs}
            options={POLL_INTERVAL_OPTIONS}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ pollIntervalMs: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Chrome & Indicators">
        <SettingsCard>
          <SettingsSwitch
            label="Workspace header button"
            hint="Show a live Swarm status button in the workspace header whenever an Antigravity agent has an active swarm."
            value={values.showHeaderButton}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ showHeaderButton: value })}
          />
          <SettingsSwitch
            label="Agent composer pill"
            hint="Show a compact Swarm pill above the composer for agents participating in a swarm."
            value={values.showComposerPill}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ showComposerPill: value })}
          />
          <SettingsSwitch
            label="Sidebar workspace badge"
            hint="Display active worker or alert counts beneath workspaces with running Antigravity swarms."
            value={values.showWorkspaceBadge}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ showWorkspaceBadge: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Board Tabs">
        <SettingsCard>
          <SettingsSwitch
            label="Show Graph & Replay tab"
            hint="Visualize @mention interactions and step through board history with timeline replay."
            value={values.showGraphTab}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ showGraphTab: value })}
          />
          <SettingsSwitch
            label="Show Raw inspector tab"
            hint="Inspect raw members.json, board.jsonl, plan.json, and view.json files on demand."
            value={values.showRawTab}
            disabled={settings.saving}
            onValueChange={(value) => savePatch({ showRawTab: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Shortcuts & Maintenance">
        <SettingsCard>
          <SettingsRow
            label="Command Center & Slash Command"
            hint="Open any Antigravity conversation and run /swarm-board (optionally with overview, board, members, graph, or raw) or search 'Open Swarm Board'."
          />
          <SettingsAction
            label="Reset all preferences"
            hint="Restore default panel placement, chrome indicators, and refresh cadence."
            actionLabel="Reset"
            disabled={settings.saving}
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  updateCachedSwarmSettings(DEFAULT_SWARM_SETTINGS);
                  toast.show("Swarm settings restored to defaults", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    padding: 16,
    gap: 16,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
});
