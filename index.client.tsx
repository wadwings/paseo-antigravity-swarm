import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  SWARM_PANEL_ID,
  SwarmWorkspaceRowBadge,
  getCachedSwarmSettings,
  loadSwarmSettingsAtStartup,
  parseSwarmTabArg,
  setPendingSwarmTab,
  startSwarmChromeController,
} from "./client/chrome";
import { createSwarmPanel } from "./client/components/SwarmPanel";
import { SettingsScreen } from "./client/SettingsScreen";

export default function contribute(client: PluginClientContext) {
  const stopSettings = loadSwarmSettingsAtStartup(client);
  const stopChrome = startSwarmChromeController(client);

  const SwarmPanelComponent = createSwarmPanel(client);

  const removeAgentPanel = client.addAgentPanel({
    id: SWARM_PANEL_ID,
    title: "Swarm",
    icon: "Network",
    locations: ["explorer", "workspace"],
    Component: SwarmPanelComponent,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-swarm-board",
    context: "agent",
    title: "Open Swarm Board",
    icon: "Network",
    keywords: ["swarm", "board", "workers", "antigravity"],
    onSelect(ctx) {
      ctx.openPanel(SWARM_PANEL_ID, {
        location: getCachedSwarmSettings().defaultPanelLocation,
      });
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "swarm-board",
    context: "agent",
    description: "Open the Antigravity Swarm board for this conversation",
    argumentHint: "[overview|board|members|graph|raw]",
    onSubmit(ctx) {
      const requestedTab = parseSwarmTabArg(ctx.args);
      if (requestedTab) {
        setPendingSwarmTab(ctx.agent.id, requestedTab);
      }
      ctx.openPanel(SWARM_PANEL_ID, {
        location: getCachedSwarmSettings().defaultPanelLocation,
      });
    },
  });

  const removeWorkspaceBadge = client.addWorkspaceRowBadgeItem({
    id: "swarm-status",
    title: "Active Swarm",
    icon: "Network",
    Component: SwarmWorkspaceRowBadge,
  });

  const removeSettingsScreen = client.addSettingsScreen({
    id: "settings",
    title: "Antigravity Swarm",
    icon: "Network",
    Component: SettingsScreen,
  });

  return () => {
    removeSettingsScreen();
    removeWorkspaceBadge();
    removeSlashCommand();
    removeCommand();
    removeAgentPanel();
    stopChrome();
    stopSettings();
  };
}
