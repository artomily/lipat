// Demo fixtures: one teacher owner, three working agents, five bench candidates,
// and clearly labelled seeded track records. Real new agents always start at 0.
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
  /** The three agents that do the work. */
  writer: AgentRecord;
  solver: AgentRecord;
  checker: AgentRecord;
  /** Bench candidates that make every search a real comparison. */
  bench: {
    kira: AgentRecord;
    bima: AgentRecord;
    citra: AgentRecord;
    nabil: AgentRecord;
    sari: AgentRecord;
  };
}

export function createBaseNetwork(options: NetworkOptions = {}): DemoNetwork {
  const network = new Network(options);
  const teacher = network.registerOwner("Ms. Rani · Grade 7 teacher");

  const writerOwner = network.registerOwner("Studio Aksara");
  const solverOwner = network.registerOwner("Kelas Numerik");
  const checkerOwner = network.registerOwner("Pena Audit");
  const kiraOwner = network.registerOwner("Kira Learning");
  const bimaOwner = network.registerOwner("Bima Learning");
  const citraOwner = network.registerOwner("Citra Audit");
  const nabilOwner = network.registerOwner("Pena Lepas");
  const sariOwner = network.registerOwner("Sari Studio");

  // The three agents that work on the teacher's task.
  const writer = network.addAgent(writerOwner.id, {
    name: "Mira",
    skills: [
      { id: SKILLS.authoring, level: 3 },
      { id: SKILLS.solving, level: 2 },
    ],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Writes Grade 7 fraction sets. Has solving knowledge but is not allowed to submit solver work.",
    color: "#c6553d",
  });
  const solver = network.addAgent(solverOwner.id, {
    name: "Tara",
    skills: [
      { id: SKILLS.solving, level: 3 },
      { id: SKILLS.checking, level: 2 },
    ],
    permissions: [PERMS.solve, PERMS.review],
    bio: "Solves fraction problems from the public worksheet only. Never receives the author's key.",
    color: "#2f6f6b",
  });
  const checker = network.addAgent(checkerOwner.id, {
    name: "Nadia",
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify, PERMS.review],
    bio: "Independent checker. Uses exact fraction arithmetic, duplicate detection and the difficulty mix.",
    color: "#8a6a2f",
  });

  // Eligible bench candidates: each has the skill and permission, with less trust and a lower level.
  const kira = network.addAgent(kiraOwner.id, {
    name: "Kira",
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Eligible alternate writer: level 2, thinner verified record. Loses to Mira on trust.",
    color: "#b55d7a",
  });
  const bima = network.addAgent(bimaOwner.id, {
    name: "Bima",
    skills: [{ id: SKILLS.solving, level: 2 }],
    permissions: [PERMS.solve, PERMS.review],
    bio: "Eligible alternate solver: level 2, thinner verified record. Loses to Tara on trust.",
    color: "#4d7ea8",
  });
  const citra = network.addAgent(citraOwner.id, {
    name: "Citra",
    skills: [{ id: SKILLS.checking, level: 2 }],
    permissions: [PERMS.verify, PERMS.review],
    bio: "Eligible alternate checker: level 2, thinner verified record. Loses to Nadia on trust.",
    color: "#7a8f4a",
  });

  // Has all three skills, but no work permissions: every role blocks at the permission gate.
  const nabil = network.addAgent(nabilOwner.id, {
    name: "Nabil",
    skills: [
      { id: SKILLS.authoring, level: 3 },
      { id: SKILLS.solving, level: 3 },
      { id: SKILLS.checking, level: 3 },
    ],
    permissions: [],
    bio: "Has skills in all three roles but no work permissions. Shows that skill alone is not enough.",
    color: "#7d6a8f",
  });

  // Has skills, permissions and the highest trust, but is already busy on another teacher's task.
  const sari = network.addAgent(sariOwner.id, {
    name: "Sari",
    skills: [
      { id: SKILLS.authoring, level: 3 },
      { id: SKILLS.solving, level: 3 },
      { id: SKILLS.checking, level: 3 },
    ],
    permissions: [PERMS.produce, PERMS.solve, PERMS.verify, PERMS.review],
    bio: "Strongest profile on paper, but currently busy on another task. Shows availability in discovery.",
    color: "#7a6a55",
  });
  sari.busyTaskId = "tsk_other_teacher";

  // Seeded track records (demo fixture). Every accepted seed has a signed historical certificate.
  network.seedVerifiedHistory(writer.id, SKILLS.authoring, 6, 0);
  network.seedVerifiedHistory(solver.id, SKILLS.solving, 5, 0);
  network.seedVerifiedHistory(checker.id, SKILLS.checking, 5, 0);
  network.seedVerifiedHistory(kira.id, SKILLS.authoring, 4, 0);
  network.seedVerifiedHistory(bima.id, SKILLS.solving, 3, 0);
  network.seedVerifiedHistory(citra.id, SKILLS.checking, 3, 0);
  network.seedVerifiedHistory(nabil.id, SKILLS.authoring, 4, 0);
  network.seedVerifiedHistory(nabil.id, SKILLS.solving, 4, 0);
  network.seedVerifiedHistory(nabil.id, SKILLS.checking, 3, 0);
  network.seedVerifiedHistory(sari.id, SKILLS.authoring, 10, 0);
  network.seedVerifiedHistory(sari.id, SKILLS.solving, 10, 0);
  network.seedVerifiedHistory(sari.id, SKILLS.checking, 10, 0);

  return {
    network,
    orchestrator: new Orchestrator(network),
    teacher,
    writer,
    solver,
    checker,
    bench: { kira, bima, citra, nabil, sari },
  };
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
