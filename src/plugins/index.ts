import type { Plugin } from "./types.ts";
import { fractionsPlugin } from "./fractions.ts";

/**
 * Plugins are the only place domain knowledge lives.
 * Add a second task type by implementing Plugin and adding it here.
 */
const PLUGINS: Plugin[] = [fractionsPlugin];

export function getPlugin(id: string): Plugin | undefined {
  return PLUGINS.find((p) => p.id === id);
}

export function listPlugins(): Plugin[] {
  return PLUGINS;
}

export { fractionsPlugin };
export type { Plugin, CheckVerdict, VerdictIssue } from "./types.ts";
