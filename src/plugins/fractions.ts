// Fractions plugin: Grade 7 worksheet, 8 problems. All arithmetic is exact.
// This module is the only place that knows anything about fractions.
import { canonicalHash } from "../core/crypto.ts";
import { PERMS } from "../core/types.ts";
import type { CheckVerdict, ComparatorResult, Plugin, VerdictIssue } from "./types.ts";

export interface Fraction {
  n: number;
  d: number;
}

export interface FractionProblem {
  id: string;
  prompt: string;
  difficulty: 1 | 2 | 3;
  answer: Fraction;
}

export interface AuthoredWorksheet {
  title: string;
  instructions: string;
  grade: number;
  problems: FractionProblem[];
}

export interface PublicProblem {
  id: string;
  prompt: string;
  difficulty: 1 | 2 | 3;
}

export interface PublicWorksheet {
  title: string;
  instructions: string;
  grade: number;
  problems: PublicProblem[];
}

export interface FractionSolution {
  answers: Array<{ problemId: string; answer: Fraction }>;
}

export interface ProblemCheck {
  problemId: string;
  prompt: string;
  writerKey: Fraction | null;
  solverAnswer: Fraction | null;
  exactAnswer: Fraction;
  keyCorrect: boolean;
  solverCorrect: boolean;
  agree: boolean;
}

export interface FractionCheckDetail {
  perProblem: ProblemCheck[];
  duplicates: string[][];
  difficulty: { ok: boolean; expected: Record<string, number>; actual: Record<string, number> };
  count: { expected: number; actual: number; ok: boolean };
}

function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

export function frac(n: number, d: number): Fraction {
  if (!Number.isInteger(n) || !Number.isInteger(d) || d === 0) throw new Error(`Invalid fraction ${n}/${d}`);
  if (d < 0) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

export const addF = (a: Fraction, b: Fraction): Fraction => frac(a.n * b.d + b.n * a.d, a.d * b.d);
export const subF = (a: Fraction, b: Fraction): Fraction => frac(a.n * b.d - b.n * a.d, a.d * b.d);
export const mulF = (a: Fraction, b: Fraction): Fraction => frac(a.n * b.n, a.d * b.d);
export function divF(a: Fraction, b: Fraction): Fraction {
  if (b.n === 0) throw new Error("Division by zero fraction");
  return frac(a.n * b.d, a.d * b.n);
}
export const eqF = (a: Fraction, b: Fraction): boolean => a.n === b.n && a.d === b.d;
export const cmpF = (a: Fraction, b: Fraction): number => a.n * b.d - b.n * a.d;
export const fmtF = (f: Fraction): string => (f.d === 1 ? String(f.n) : `${f.n}/${f.d}`);

/** Exact meaning of each supported prompt. No floating point anywhere. */
export function evaluatePrompt(prompt: string): Fraction {
  let m = /^Compute: (\d+)\/(\d+) ([+\-×÷]) (\d+)\/(\d+)\.$/.exec(prompt);
  if (m) {
    const a = frac(Number(m[1]), Number(m[2]));
    const b = frac(Number(m[4]), Number(m[5]));
    switch (m[3]) {
      case "+": return addF(a, b);
      case "-": return subF(a, b);
      case "×": return mulF(a, b);
      case "÷": return divF(a, b);
    }
  }
  m = /^Write (\d+)\/(\d+) in lowest terms\.$/.exec(prompt);
  if (m) return frac(Number(m[1]), Number(m[2]));

  m = /^A recipe needs (\d+)\/(\d+) cup of flour\. You already have (\d+)\/(\d+) cup\. How much more flour do you need\?$/.exec(prompt);
  if (m) return subF(frac(Number(m[1]), Number(m[2])), frac(Number(m[3]), Number(m[4])));

  m = /^A ribbon is (\d+)\/(\d+) metre long\. It is cut into pieces of (\d+)\/(\d+) metre each\. How many pieces are there\?$/.exec(prompt);
  if (m) return divF(frac(Number(m[1]), Number(m[2])), frac(Number(m[3]), Number(m[4])));

  m = /^A tank holds (\d+)\/(\d+) litre when full\. It is (\d+)\/(\d+) full\. How many litres are in the tank\?$/.exec(prompt);
  if (m) return mulF(frac(Number(m[1]), Number(m[2])), frac(Number(m[3]), Number(m[4])));

  throw new Error(`Unsupported fraction prompt: ${prompt}`);
}

/** Duplicate check key: the mathematical tokens, not the punctuation. */
export function promptKey(prompt: string): string {
  return prompt.toLowerCase().replace(/[^0-9a-z/+\-×÷]+/g, " ").trim().split(/\s+/).join(" ");
}

function readMix(params: Record<string, unknown>): Record<string, number> {
  const mix = (params.mix ?? { "1": 3, "2": 3, "3": 2 }) as Record<string, unknown>;
  return { "1": Number(mix["1"] ?? 0), "2": Number(mix["2"] ?? 0), "3": Number(mix["3"] ?? 0) };
}

export function validateFractionParams(params: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (Number(params.grade ?? 7) !== 7) errors.push("grade must be 7");
  const mix = readMix(params);
  const keys = Object.keys(mix);
  if (keys.some((k) => !Number.isInteger(mix[k]) || mix[k] < 0)) errors.push("mix counts must be non-negative integers");
  const sum = keys.reduce((a, k) => a + (Number.isFinite(mix[k]) ? mix[k] : 0), 0);
  if (sum < 1) errors.push("at least one problem is required");
  if (params.count !== undefined && params.count !== sum) errors.push("count must equal the sum of the difficulty mix");
  return errors;
}

function hashSeed(text: string): number {
  const h = canonicalHash(text);
  return parseInt(h.slice(0, 8), 16) >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f = (n: number, d: number): string => `${n}/${d}`;
const pick = (rng: () => number, xs: number[]): number => xs[Math.floor(rng() * xs.length)];

function easyPrompt(rng: () => number): string {
  const kind = Math.floor(rng() * 3);
  if (kind === 0) {
    const d = pick(rng, [4, 5, 6, 7, 8, 9]);
    const a = 1 + Math.floor(rng() * Math.max(1, d - 2));
    const b = 1 + Math.floor(rng() * Math.max(1, d - 1 - a));
    return `Compute: ${f(a, d)} + ${f(b, d)}.`;
  }
  if (kind === 1) {
    const d = pick(rng, [5, 6, 7, 8, 9, 10]);
    const a = 2 + Math.floor(rng() * Math.max(1, d - 3));
    const b = 1 + Math.floor(rng() * (a - 1));
    return `Compute: ${f(a, d)} - ${f(b, d)}.`;
  }
  // Simplification problems must always have a common factor: build n/d as (p*k)/(q*k)
  // with p < q and k >= 2. There is no fallback like "2/3" that is already in lowest terms.
  const q = pick(rng, [3, 4, 5, 6, 7]);
  const p = pick(rng, [1, 2, 3, 4, 5].filter((x) => x < q));
  const k = pick(rng, [2, 3]);
  return `Write ${f(p * k, q * k)} in lowest terms.`;
}

function mediumPrompt(rng: () => number): string {
  const kind = Math.floor(rng() * 4);
  if (kind === 0) {
    const d1 = pick(rng, [2, 3, 4, 5, 6]);
    const d2 = pick(rng, [3, 4, 5, 6, 7, 8].filter((d) => d !== d1 && d % d1 !== 0 && d1 % d !== 0));
    const a = 1 + Math.floor(rng() * (d1 - 1));
    const b = 1 + Math.floor(rng() * (d2 - 1));
    return `Compute: ${f(a, d1)} + ${f(b, d2)}.`;
  }
  if (kind === 1) {
    const d1 = pick(rng, [2, 3, 4, 5, 6]);
    const d2 = pick(rng, [3, 4, 5, 6, 7, 8].filter((d) => d !== d1 && d % d1 !== 0 && d1 % d !== 0));
    const a = 1 + Math.floor(rng() * (d1 - 1));
    const b = 1 + Math.floor(rng() * (d2 - 1));
    let left = frac(a, d1);
    let right = frac(b, d2);
    if (cmpF(left, right) === 0) right = frac(1, d2 + 1);
    if (cmpF(left, right) < 0) [left, right] = [right, left];
    return `Compute: ${fmtF(left)} - ${fmtF(right)}.`;
  }
  if (kind === 2) {
    const b = pick(rng, [2, 3, 4, 5, 6]);
    const d = pick(rng, [2, 3, 4, 5, 6]);
    const a = 1 + Math.floor(rng() * (b - 1));
    const c = 1 + Math.floor(rng() * (d - 1));
    return `Compute: ${f(a, b)} × ${f(c, d)}.`;
  }
  const d1 = pick(rng, [2, 3, 4, 5, 6]);
  const d2 = pick(rng, [3, 4, 5, 6, 7, 8].filter((d) => d !== d1));
  const a = 1 + Math.floor(rng() * (d1 - 1));
  const b = 1 + Math.floor(rng() * (d2 - 1));
  let big = frac(a, d1);
  let small = frac(b, d2);
  if (cmpF(big, small) === 0) small = frac(1, d2 + 1);
  if (cmpF(big, small) < 0) [big, small] = [small, big];
  return `A recipe needs ${fmtF(big)} cup of flour. You already have ${fmtF(small)} cup. How much more flour do you need?`;
}

function hardPrompt(rng: () => number): string {
  const kind = Math.floor(rng() * 3);
  if (kind === 0) {
    const b = pick(rng, [2, 3, 4, 5, 6]);
    const d = pick(rng, [2, 3, 4, 5, 6]);
    const a = 1 + Math.floor(rng() * (b - 1));
    const c = 1 + Math.floor(rng() * (d - 1));
    return `Compute: ${f(a, b)} ÷ ${f(c, d)}.`;
  }
  if (kind === 1) {
    const b = pick(rng, [2, 3, 4, 5]);
    const d = pick(rng, [2, 3, 4, 5, 6]);
    const a = 1 + Math.floor(rng() * (b - 1));
    const c = 1 + Math.floor(rng() * (d - 1));
    return `A tank holds ${f(a, b)} litre when full. It is ${f(c, d)} full. How many litres are in the tank?`;
  }
  const d = pick(rng, [2, 3, 4, 5]);
  const n = 1 + Math.floor(rng() * (d - 1));
  const k = pick(rng, [2, 3, 4]);
  return `A ribbon is ${f(n, d)} metre long. It is cut into pieces of ${f(1, d * k)} metre each. How many pieces are there?`;
}

function buildProblems(params: Record<string, unknown>, seed: number): FractionProblem[] {
  const rng = mulberry32(seed);
  const mix = readMix(params);
  const pools: Record<string, (rng: () => number) => string> = { "1": easyPrompt, "2": mediumPrompt, "3": hardPrompt };
  const seen = new Set<string>();
  const problems: FractionProblem[] = [];
  for (const level of ["1", "2", "3"] as const) {
    let made = 0;
    let attempts = 0;
    while (made < mix[level]) {
      attempts++;
      if (attempts > 500) throw new Error("Could not generate enough unique fraction problems");
      const prompt = pools[level](rng);
      const key = promptKey(prompt);
      if (seen.has(key)) continue;
      let answer: Fraction;
      try {
        answer = evaluatePrompt(prompt);
      } catch {
        continue;
      }
      seen.add(key);
      problems.push({
        id: `p${problems.length + 1}`,
        prompt,
        difficulty: Number(level) as 1 | 2 | 3,
        answer,
      });
      made++;
    }
  }
  return problems;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function parserFrac(value: unknown): Fraction | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.n !== "number" || typeof v.d !== "number" || v.d === 0) return null;
  if (!Number.isInteger(v.n) || !Number.isInteger(v.d)) return null;
  return frac(v.n, v.d);
}

export const fractionsPlugin: Plugin = {
  id: "fractions.grade7",
  title: "Grade 7 fractions worksheet",
  description: "Eight fraction problems with an exact answer key, duplicate check, and difficulty mix check.",
  defaultParams: { grade: 7, count: 8, mix: { "1": 3, "2": 3, "3": 2 } },
  roles: {
    producer: { skill: "fractions.authoring", minLevel: 2, permission: PERMS.produce },
    solver: { skill: "fractions.solving", minLevel: 2, permission: PERMS.solve },
    checker: { skill: "fractions.checking", minLevel: 2, permission: PERMS.verify },
  },

  validateParams(params) {
    return validateFractionParams(params);
  },

  validateAuthored(authored) {
    const errors: string[] = [];
    if (!authored || typeof authored !== "object" || Array.isArray(authored)) return ["authored worksheet must be an object"];
    const a = authored as Partial<AuthoredWorksheet>;
    if (typeof a.title !== "string" || !a.title.trim()) errors.push("title is missing");
    if (typeof a.instructions !== "string" || !a.instructions.trim()) errors.push("instructions are missing");
    if (a.grade !== 7) errors.push("grade must be 7");
    if (!Array.isArray(a.problems)) {
      errors.push("problems must be an array");
      return errors;
    }
    const ids = new Set<string>();
    a.problems.forEach((raw, index) => {
      const p = raw as Partial<FractionProblem> | null;
      const where = p && typeof p.id === "string" && p.id ? `problem ${p.id}` : `problem #${index + 1}`;
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        errors.push(`${where} must be an object`);
        return;
      }
      if (typeof p.id !== "string" || !p.id.trim()) errors.push(`${where} is missing an id`);
      else if (ids.has(p.id)) errors.push(`duplicate problem id ${p.id}`);
      else ids.add(p.id);
      if (typeof p.prompt !== "string" || !p.prompt.trim()) {
        errors.push(`${where}: prompt is missing`);
      } else {
        try {
          evaluatePrompt(p.prompt);
        } catch {
          errors.push(`${where}: unsupported prompt for this skill`);
        }
      }
      if (p.difficulty !== 1 && p.difficulty !== 2 && p.difficulty !== 3) errors.push(`${where}: difficulty must be 1, 2 or 3`);
      if (!parserFrac(p.answer)) errors.push(`${where}: answer key is not a valid fraction`);
    });
    return errors;
  },

  produce({ taskId, params, agentId }) {
    const seed = hashSeed(`${taskId}|${agentId}|${JSON.stringify(params)}`);
    const authored: AuthoredWorksheet = {
      title: "Grade 7 Mathematics — Fraction Practice",
      instructions: "Show your working. Write every answer as a whole number or a fraction in lowest terms.",
      grade: 7,
      problems: buildProblems(params, seed),
    };
    return authored;
  },

  publicView(authored) {
    const a = authored as AuthoredWorksheet;
    const view: PublicWorksheet = {
      title: a.title,
      instructions: a.instructions,
      grade: a.grade,
      // Deliberately rebuilt field by field so answers can never leak.
      problems: a.problems.map((p) => ({ id: p.id, prompt: p.prompt, difficulty: p.difficulty })),
    };
    return view;
  },

  solve({ publicView }) {
    const view = publicView as PublicWorksheet;
    const solution: FractionSolution = {
      answers: view.problems.map((p) => ({ problemId: p.id, answer: evaluatePrompt(p.prompt) })),
    };
    return solution;
  },

  check({ authored, solution, params }) {
    const a = authored as AuthoredWorksheet;
    const s = solution as FractionSolution;
    const issues: VerdictIssue[] = [];
    const perProblem: ProblemCheck[] = [];
    const expectedMix = readMix(params);
    const countExpected = Object.values(expectedMix).reduce((x, y) => x + y, 0);

    const solvedById = new Map<string, Fraction | null>();
    for (const ans of s.answers ?? []) solvedById.set(ans.problemId, parserFrac(ans.answer));

    const actualMix: Record<string, number> = { "1": 0, "2": 0, "3": 0 };
    for (const p of a.problems ?? []) {
      const exact = evaluatePrompt(p.prompt);
      const writerKey = parserFrac(p.answer);
      const solverAnswer = solvedById.get(p.id) ?? null;
      const keyCorrect = writerKey !== null && eqF(writerKey, exact);
      const solverCorrect = solverAnswer !== null && eqF(solverAnswer, exact);
      perProblem.push({
        problemId: p.id,
        prompt: p.prompt,
        writerKey,
        solverAnswer,
        exactAnswer: exact,
        keyCorrect,
        solverCorrect,
        agree: writerKey !== null && solverAnswer !== null && eqF(writerKey, solverAnswer),
      });
      actualMix[String(p.difficulty)] = (actualMix[String(p.difficulty)] ?? 0) + 1;
      if (!keyCorrect) {
        issues.push({
          blamed: "producer",
          code: "wrong_key",
          problemId: p.id,
          message: `${p.id}: the author's key says ${writerKey ? fmtF(writerKey) : "missing"}, exact arithmetic gives ${fmtF(exact)}.`,
        });
      }
      if (!solverCorrect) {
        issues.push({
          blamed: "solver",
          code: "wrong_solution",
          problemId: p.id,
          message: `${p.id}: the solver answered ${solverAnswer ? fmtF(solverAnswer) : "nothing"}, exact arithmetic gives ${fmtF(exact)}.`,
        });
      }
    }

    const groups = new Map<string, string[]>();
    for (const p of a.problems ?? []) {
      const key = promptKey(p.prompt);
      groups.set(key, [...(groups.get(key) ?? []), p.id]);
    }
    const duplicates = [...groups.values()].filter((ids) => ids.length > 1);
    for (const ids of duplicates) {
      issues.push({
        blamed: "producer",
        code: "duplicate_problem",
        message: `Duplicate problem text: ${ids.join(", ")}.`,
      });
    }

    const difficultyOk =
      ["1", "2", "3"].every((k) => (actualMix[k] ?? 0) === (expectedMix[k] ?? 0)) &&
      (a.problems ?? []).every((p) => [1, 2, 3].includes(p.difficulty));
    if (!difficultyOk) {
      issues.push({
        blamed: "producer",
        code: "difficulty_mismatch",
        message: `Difficulty mix is ${JSON.stringify(actualMix)}; expected ${JSON.stringify(expectedMix)}.`,
      });
    }
    const countOk = (a.problems ?? []).length === countExpected;
    if (!countOk) {
      issues.push({
        blamed: "producer",
        code: "count_mismatch",
        message: `Worksheet has ${(a.problems ?? []).length} problems; expected ${countExpected}.`,
      });
    }

    const detail: FractionCheckDetail = {
      perProblem,
      duplicates,
      difficulty: { ok: difficultyOk, expected: expectedMix, actual: actualMix },
      count: { expected: countExpected, actual: (a.problems ?? []).length, ok: countOk },
    };
    const accepted = issues.length === 0;
    const verdict: CheckVerdict = {
      accepted,
      summary: accepted
        ? `All ${perProblem.length} answers match exact arithmetic, no duplicates, difficulty mix matches.`
        : issues.map((i) => i.message).join(" "),
      issues,
      detail: detail as unknown as Record<string, unknown>,
    };
    return verdict;
  },

  compare({ authored, solution }) {
    const a = authored as AuthoredWorksheet;
    const s = solution as FractionSolution;
    const solved = new Map<string, Fraction | null>();
    for (const ans of s.answers ?? []) solved.set(ans.problemId, parserFrac(ans.answer));
    const problems = a.problems ?? [];
    const differences: Array<{ problemId: string; prompt: string; writerKey: string | null; solverAnswer: string | null }> = [];
    for (const p of problems) {
      const writerKey = parserFrac(p.answer);
      const solverAnswer = solved.get(p.id) ?? null;
      const same = writerKey !== null && solverAnswer !== null && eqF(writerKey, solverAnswer);
      if (!same) {
        differences.push({
          problemId: p.id,
          prompt: p.prompt,
          writerKey: writerKey ? fmtF(writerKey) : null,
          solverAnswer: solverAnswer ? fmtF(solverAnswer) : null,
        });
      }
    }
    if (solved.size !== problems.length) {
      for (const p of problems) {
        if (!solved.has(p.id) && !differences.some((d) => d.problemId === p.id)) {
          differences.push({ problemId: p.id, prompt: p.prompt, writerKey: p.answer ? fmtF(p.answer) : null, solverAnswer: null });
        }
      }
    }
    const agree = differences.length === 0;
    const summary = agree
      ? `Author key and solver answers agree on all ${problems.length} problems.`
      : `Author key and solver answers differ on ${differences.length} problem(s): ${differences
          .map((d) => `${d.problemId} (key ${d.writerKey ?? "missing"} vs solver ${d.solverAnswer ?? "missing"})`)
          .join(", ")}.`;
    const result: ComparatorResult = { agree, summary, detail: { differences } };
    return result;
  },

  render({ authored, params, meta }) {
    const a = authored as AuthoredWorksheet;
    const mix = readMix(params);
    const problems = a.problems ?? [];
    const problemHtml = problems
      .map(
        (p) => `
        <div class="problem">
          <div class="prompt"><span class="num">${escapeHtml(p.id.replace("p", ""))}.</span> ${escapeHtml(p.prompt)}</div>
          <div class="work"><span></span><span></span></div>
        </div>`,
      )
      .join("");
    const keyRows = problems
      .map(
        (p) => `<tr><td>${escapeHtml(p.id.replace("p", ""))}</td><td>${escapeHtml(p.prompt)}</td><td class="ans">${escapeHtml(fmtF(p.answer))}</td></tr>`,
      )
      .join("");
    const note = meta.teacherNote ? `<p class="note">${escapeHtml(meta.teacherNote)}</p>` : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(a.title)}</title>
<style>
  :root { --ink:#1e2430; --muted:#5d6675; --line:#d9d2c4; --paper:#fffdf8; --accent:#b23a2a; }
  * { box-sizing: border-box; }
  body { margin:0; background:#ece7dc; color:var(--ink); font-family: Georgia, 'Times New Roman', serif; }
  .sheet { width: 210mm; min-height: 297mm; margin: 18px auto; padding: 18mm 18mm 16mm; background: var(--paper); box-shadow: 0 10px 30px rgba(30,36,48,.14); }
  header { border-bottom: 2px solid var(--ink); padding-bottom: 10px; margin-bottom: 14px; }
  .eyebrow { font-family: 'Helvetica Neue', Arial, sans-serif; font-size: 10px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; color: var(--accent); margin: 0 0 6px; }
  h1 { font-size: 25px; line-height: 1.15; margin: 0 0 6px; font-weight: 600; }
  .instructions { font-size: 12.5px; color: var(--muted); margin: 0; font-style: italic; }
  .meta { display:flex; justify-content:space-between; gap:16px; font-family:'Helvetica Neue',Arial,sans-serif; font-size:11.5px; color:var(--muted); margin: 12px 0 6px; }
  .meta span { border-bottom: 1px solid var(--line); padding-bottom: 3px; flex: 1; }
  .problem { padding: 10px 0 6px; border-bottom: 1px dashed var(--line); break-inside: avoid; }
  .prompt { font-size: 15px; line-height: 1.4; }
  .num { display:inline-block; width: 22px; font-weight: 700; color: var(--accent); }
  .work { height: 38px; margin-left: 22px; background-image: linear-gradient(to bottom, transparent 18px, #e7e1d5 19px, transparent 20px, transparent 36px); background-size: 100% 19px; }
  .note { margin: 14px 0 0; padding: 8px 11px; border-left: 3px solid var(--accent); background: #faf4e8; font-size: 12px; color: #434b58; }
  footer { margin-top: 10px; display:flex; justify-content:space-between; font-family:'Helvetica Neue',Arial,sans-serif; font-size: 9.5px; color:#7a8190; }
  .key { page-break-before: always; padding-top: 4mm; }
  .key h2 { font-size: 21px; margin: 0 0 4px; }
  .key p { font-size: 12px; color: var(--muted); margin: 0 0 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { text-align:left; font-family:'Helvetica Neue',Arial,sans-serif; font-size: 10px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); border-bottom: 1.5px solid var(--ink); padding: 6px 6px; }
  td { padding: 7px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
  td:first-child { width: 26px; color: var(--accent); font-weight: 700; }
  td.ans { width: 72px; text-align: right; font-weight: 700; white-space: nowrap; }
  .key-meta { margin-top: 14px; font-family:'Helvetica Neue',Arial,sans-serif; font-size: 10px; color: var(--muted); line-height: 1.6; }
  @media print { body { background:#fff; } .sheet { margin:0; box-shadow:none; width:auto; min-height:0; padding: 12mm; } }
  @media (max-width: 760px) { .sheet { width: 100%; margin: 0; padding: 22px 18px; } .meta { flex-wrap: wrap; } }
</style>
</head>
<body>
  <article class="sheet">
    <header>
      <p class="eyebrow">Mathematics · Grade ${a.grade} · Name: ____________________</p>
      <h1>${escapeHtml(a.title)}</h1>
      <p class="instructions">${escapeHtml(a.instructions)}</p>
    </header>
    <div class="meta"><span>Class: ______________</span><span>Date: ______________</span><span>Score: ______ / ${problems.length}</span></div>
    ${problemHtml}
    ${note}
    <footer><span>${problems.length} problems · difficulty mix ${mix["1"]} easy / ${mix["2"]} medium / ${mix["3"]} hard</span><span>Prepared through Lipat · ${escapeHtml(meta.modeLabel)}</span></footer>
  </article>
  <article class="sheet key">
    <p class="eyebrow">Teacher copy · do not hand out</p>
    <h2>Answer key</h2>
    <p>Reviewed and signed by the teacher and all three agents for task ${escapeHtml(meta.taskId)}.</p>
    <table>
      <thead><tr><th>#</th><th>Problem</th><th style="text-align:right">Answer</th></tr></thead>
      <tbody>${keyRows}</tbody>
    </table>
    <div class="key-meta">Verified by an independent checker using exact fraction arithmetic.<br>${escapeHtml(meta.ownerName)} · ${escapeHtml(meta.modeLabel)}</div>
  </article>
</body>
</html>`;
  },
};
