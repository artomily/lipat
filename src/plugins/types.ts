import type { Role } from "../core/types.ts";

export interface RoleRequirement {
  skill: string;
  minLevel: number;
  permission: string;
}

export interface VerdictIssue {
  blamed: "producer" | "solver" | "checker" | "both";
  code: string;
  message: string;
  problemId?: string;
}

/** Every plugin returns this shape from check(). The core never looks inside the math. */
export interface CheckVerdict {
  accepted: boolean;
  summary: string;
  issues: VerdictIssue[];
  /** Plugin-specific detail for the UI and teacher report. */
  detail?: Record<string, unknown>;
}

export interface ComparatorResult {
  agree: boolean;
  summary: string;
  detail?: unknown;
}

export interface Plugin {
  id: string;
  title: string;
  description: string;
  defaultParams: Record<string, unknown>;
  roles: Record<Role, RoleRequirement>;
  validateParams(params: Record<string, unknown>): string[];
  produce(ctx: { taskId: string; params: Record<string, unknown>; agentId: string }): unknown;
  /**
   * Optional structural check of a producer's submitted artifact, run by the
   * core BEFORE the solver or checker ever sees it. Return human-readable errors;
   * an empty array means valid. A malformed artifact is a producer fault.
   */
  validateAuthored?(authored: unknown): string[];
  /** Strip everything the solver must not see (above all, the author's answers). */
  publicView(authored: unknown): unknown;
  solve(ctx: { publicView: unknown; params: Record<string, unknown> }): unknown;
  check(ctx: { authored: unknown; solution: unknown; params: Record<string, unknown> }): CheckVerdict;
  /**
   * Cheap cross-check run by the core after producer and solver submit.
   * The core only reads `agree`: if the two results disagree while the checker
   * accepts, the round is held for a second independent checker.
   */
  compare(ctx: { authored: unknown; solution: unknown; params: Record<string, unknown> }): ComparatorResult;
  render(ctx: {
    authored: unknown;
    solution: unknown;
    params: Record<string, unknown>;
    meta: { taskId: string; title: string; ownerName: string; modeLabel: string; teacherNote?: string };
  }): string;
}
