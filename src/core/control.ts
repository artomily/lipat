// Human control: stop one agent, stop all, cooperative checkpoints, release.
import type { Network } from "./network.ts";
import type { AgentRecord, TaskRecord } from "./types.ts";
import { PolicyError, StopError } from "./errors.ts";

export function stopAgent(net: Network, agentId: string, reason = "Human pressed Stop"): AgentRecord {
  const agent = net.agents.get(agentId);
  if (!agent) throw new PolicyError("Unknown agent");
  if (!agent.stopped) {
    agent.stopped = true;
    net.log(
      "control.stop_agent",
      { name: "Human supervisor" },
      `Stopped agent ${agent.name}`,
      `${reason}. The agent is removed from discovery and its signed messages are refused. Any task using it halts at the next checkpoint.`,
      agent.busyTaskId ?? undefined,
      { agentId: agent.id },
    );
    agent.stoppedSeq = net.seq;
  }
  return agent;
}

export function resumeAgent(net: Network, agentId: string): AgentRecord {
  const agent = net.agents.get(agentId);
  if (!agent) throw new PolicyError("Unknown agent");
  if (agent.stopped) {
    agent.stopped = false;
    agent.stoppedSeq = undefined;
    net.log(
      "control.resume_agent",
      { name: "Human supervisor" },
      `Resumed agent ${agent.name}`,
      "Human cleared the stop flag. The agent may be chosen again for new tasks.",
      undefined,
      { agentId: agent.id },
    );
  }
  return agent;
}

export function resumeAll(net: Network): number {
  let changed = 0;
  for (const agent of net.agents.values()) {
    if (agent.stopped) {
      agent.stopped = false;
      agent.stoppedSeq = undefined;
      changed++;
    }
  }
  if (changed > 0) {
    net.log(
      "control.resume_all",
      { name: "Human supervisor" },
      `Resumed all agents (${changed} were stopped)`,
      "Human cleared every stop flag. Stopped tasks stay stopped; start a new task to continue.",
      undefined,
      { changed, totalAgents: net.agents.size },
    );
  }
  return changed;
}

export function stopAll(net: Network): number {
  let changed = 0;
  for (const agent of net.agents.values()) {
    if (!agent.stopped) {
      agent.stopped = true;
      changed++;
    }
  }
  for (const task of net.tasks.values()) {
    if (task.status === "running") task.cancelRequested = true;
  }
  net.log(
    "control.stop_all",
    { name: "Human supervisor" },
    `Stopped all agents (${changed} were active)`,
    "Human pressed Stop all. Every agent is stopped and every running task is marked to cancel at its next checkpoint.",
    undefined,
    { changed, totalAgents: net.agents.size },
  );
  for (const agent of net.agents.values()) agent.stoppedSeq = net.seq;
  return changed;
}

export async function checkpoint(net: Network, task: TaskRecord, label: string): Promise<void> {
  if (net.checkpointHook) await net.checkpointHook(label, task);
  if (net.stepDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, net.stepDelayMs));
  assertCanContinue(net, task);
}

export function assertCanContinue(net: Network, task: TaskRecord): void {
  if (net.abortSignal?.aborted) throw new StopError("Stopped by human: Stop all cancelled the running attack.", "all");
  if (task.cancelRequested) throw new StopError("Stopped by human: Stop all was pressed.", "all");
  for (const id of task.currentAgents ?? []) {
    const agent = net.agents.get(id);
    if (agent?.stopped) throw new StopError(`Stopped by human: ${agent.name} is stopped.`, "agent");
  }
}

export function releaseTaskAgents(net: Network, taskId: string): void {
  for (const agent of net.agents.values()) {
    if (agent.busyTaskId === taskId) agent.busyTaskId = null;
  }
}
