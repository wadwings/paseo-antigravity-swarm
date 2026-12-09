import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const SWARM_PANEL_LOCATIONS = ["explorer", "workspace"] as const;
export const SwarmPanelLocationSchema = z.enum(SWARM_PANEL_LOCATIONS);
export type SwarmPanelLocation = z.infer<typeof SwarmPanelLocationSchema>;

export const SWARM_POLL_INTERVAL_OPTIONS = ["1000", "2000", "5000"] as const;
export const SwarmPollIntervalSchema = z.enum(SWARM_POLL_INTERVAL_OPTIONS);
export type SwarmPollInterval = z.infer<typeof SwarmPollIntervalSchema>;

export const DEFAULT_SWARM_SETTINGS = {
  defaultPanelLocation: "explorer",
  showHeaderButton: true,
  showComposerPill: true,
  showWorkspaceBadge: true,
  showGraphTab: true,
  showRawTab: true,
  pollIntervalMs: "2000",
} as const;

export const SWARM_SETTINGS_SCHEMA = z.object({
  defaultPanelLocation: SwarmPanelLocationSchema.default(
    DEFAULT_SWARM_SETTINGS.defaultPanelLocation,
  ),
  showHeaderButton: z.boolean().default(DEFAULT_SWARM_SETTINGS.showHeaderButton),
  showComposerPill: z.boolean().default(DEFAULT_SWARM_SETTINGS.showComposerPill),
  showWorkspaceBadge: z.boolean().default(DEFAULT_SWARM_SETTINGS.showWorkspaceBadge),
  showGraphTab: z.boolean().default(DEFAULT_SWARM_SETTINGS.showGraphTab),
  showRawTab: z.boolean().default(DEFAULT_SWARM_SETTINGS.showRawTab),
  pollIntervalMs: SwarmPollIntervalSchema.default(DEFAULT_SWARM_SETTINGS.pollIntervalMs),
});

export type SwarmSettings = z.infer<typeof SWARM_SETTINGS_SCHEMA>;

export const SWARM_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: SWARM_SETTINGS_SCHEMA,
});

export function parsePollIntervalMs(value: string | number | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 500) {
    return 2000;
  }
  return Math.min(60_000, Math.round(parsed));
}
