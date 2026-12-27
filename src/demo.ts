// Demo fixtures: one teacher owner, three honest rule-based agents, seeded track records.
// Seeded history is clearly labelled; real new agents always start at trust 0.
import { Network, type NetworkOptions } from "./core/network.ts";
import { Orchestrator, type NewTaskInput } from "./core/orchestrator.ts";
import { PERMS, type AgentRecord, type OwnerRecord } from "./core/types.ts";

export const SKILLS = {
  authoring: "fractions.authoring",
  solving: "fractions.solving",
  checking: "fractions.checking",
} as const;

export interface DemoNetwork {
  network: Network;
  orchestrator: Orchestrator;
  teacher: OwnerRecord;
  writer: AgentRecord;
  solver: AgentRecord;
  checker: AgentRecord;
}

export function createBaseNetwork(options: NetworkOptions = {}): DemoNetwork {
  const network = new Network(options);
  const teacher = network.registerOwner("Ms. Rani · Grade 7 teacher");
  const writerOwner = network.registerOwner("Studio Aksara");
  const solverOwner = network.registerOwner("Kelas Numerik");
  const checkerOwner = network.registerOwner("Pena Audit");

  const writer = network.registerAgent({
    name: "Mira",
    ownerId: writerOwner.id,
    skills: [
      { id: SKILLS.authoring, level: 3 },
      { id: SKILLS.solving, level: 2 },
    ],
    permissions: [PERMS.produce],
    bio: "Writes Grade 7 fraction sets. Has solving knowledge but is not allowed to submit solver work.",
    color: "#c6553d",
  });
  const solver = network.registerAgent({
    name: "Tara",
    ownerId: solverOwner.id,
    skills: [
      { id: SKILLS.solving, level: 3 },
      { id: SKILLS.checking, level: 2 },
    ],
    permissions: [PERMS.solve],
    bio: "Solves fraction problems from the public worksheet only. Never receives the author's key.",
    color: "#2f6f6b",
  });
  const checker = network.registerAgent({
    name: "Nadia",
    ownerId: checkerOwner.id,
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify],
    bio: "Independent checker. Uses exact fraction arithmetic, duplicate detection and the difficulty mix.",
    color: "#8a6a2f",
  });

  network.seedVerifiedHistory(writer.id, SKILLS.authoring, 6, 0);
  network.seedVerifiedHistory(solver.id, SKILLS.solving, 5, 0);
  network.seedVerifiedHistory(checker.id, SKILLS.checking, 5, 0);

  return { network, orchestrator: new Orchestrator(network), teacher, writer, solver, checker };
}

export function worksheetTask(teacherId: string, title = "Grade 7 Fractions — Practice Set A"): NewTaskInput {
  return {
    title,
    moduleId: "fractions.grade7",
    params: { grade: 7, count: 8, mix: { "1": 3, "2": 3, "3": 2 } },
    ownerId: teacherId,
    maxRounds: 3,
  };
}
