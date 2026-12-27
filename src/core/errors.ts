// Small shared error types. Keeping them in one file avoids import cycles.

export class StopError extends Error {
  kind: "agent" | "all";
  constructor(message: string, kind: "agent" | "all") {
    super(message);
    this.name = "StopError";
    this.kind = kind;
  }
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export class TaskFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskFailure";
  }
}
