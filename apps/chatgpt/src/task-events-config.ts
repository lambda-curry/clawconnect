import { resolve } from "node:path";
import type { TaskEventsOptions } from "./task-events.js";

/** The aggregate the entrypoint may log: never a principal, token, or binding. */
export interface TaskEventsSummary {
  enabled: boolean;
  /** "all" registered agents, or how many the canary names. */
  canary: "all" | number;
  replay: "memory" | "disk";
}

/**
 * Task-event configuration from the environment.
 *
 *   CLAWCONNECT_TASK_EVENTS         unset/empty → on; true/false/1/0 (any case)
 *   CLAWCONNECT_TASK_EVENTS_AGENTS  optional canary: comma-separated registered agent ids
 *   CLAWCONNECT_TASK_EVENTS_DIR     optional durable replay directory
 *
 * Anything it cannot read exactly throws, so the process fails closed at
 * startup rather than serving a canary nobody intended. Errors name the
 * variable and the rule it broke, never the value it held. `false` is checked
 * first and ignores the other two, so the rollback switch works even when a
 * canary value is what broke.
 */
export function taskEventsFromEnv(
  env: NodeJS.ProcessEnv,
  agentIds: readonly string[],
): { taskEvents: TaskEventsOptions | false; summary: TaskEventsSummary } {
  const raw = env.CLAWCONNECT_TASK_EVENTS?.trim().toLowerCase() ?? "";
  let enabled: boolean;
  if (raw === "" || raw === "true" || raw === "1") enabled = true;
  else if (raw === "false" || raw === "0") enabled = false;
  else throw new Error("CLAWCONNECT_TASK_EVENTS must be true, false, 1, or 0");

  if (!enabled)
    return { taskEvents: false, summary: { enabled: false, canary: "all", replay: "memory" } };

  const options: TaskEventsOptions = {};
  if (env.CLAWCONNECT_TASK_EVENTS_AGENTS !== undefined) {
    const entries = env.CLAWCONNECT_TASK_EVENTS_AGENTS.split(",").map((entry) => entry.trim());
    if (entries.some((entry) => entry === "")) {
      throw new Error(
        "CLAWCONNECT_TASK_EVENTS_AGENTS is set but has an empty entry; unset it to serve every agent",
      );
    }
    const known = new Set(agentIds);
    const unknown = entries.filter((entry) => !known.has(entry)).length;
    if (unknown > 0) {
      // The count, never the values: a mistyped entry can be anything.
      throw new Error(
        `CLAWCONNECT_TASK_EVENTS_AGENTS names ${unknown} unregistered agent id(s); every entry must be a registered agent id`,
      );
    }
    options.agents = [...new Set(entries)];
  }
  const dir = env.CLAWCONNECT_TASK_EVENTS_DIR?.trim();
  if (dir) options.replayStoreDir = resolve(dir);

  return {
    taskEvents: options,
    summary: {
      enabled: true,
      canary: options.agents ? options.agents.length : "all",
      replay: options.replayStoreDir ? "disk" : "memory",
    },
  };
}
