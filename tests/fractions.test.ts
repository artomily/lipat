import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addF,
  divF,
  eqF,
  evaluatePrompt,
  fmtF,
  frac,
  fractionsPlugin,
  mulF,
  promptKey,
  subF,
  type AuthoredWorksheet,
  type FractionSolution,
  type PublicWorksheet,
} from "../src/plugins/fractions.ts";

test("fraction arithmetic is exact and reduced", () => {
  assert.equal(fmtF(addF(frac(1, 3), frac(1, 6))), "1/2");
  assert.equal(fmtF(subF(frac(2, 3), frac(1, 4))), "5/12");
  assert.equal(fmtF(mulF(frac(3, 4), frac(2, 3))), "1/2");
  assert.equal(fmtF(divF(frac(2, 3), frac(4, 5))), "5/6");
  assert.deepEqual(frac(6, -8), { n: -3, d: 4 });
  assert.equal(eqF(frac(2, 4), frac(1, 2)), true);
  assert.throws(() => frac(1, 0), /Invalid fraction/);
  assert.equal(fmtF(evaluatePrompt("Compute: 2/3 - 1/6.")), "1/2");
  assert.throws(() => evaluatePrompt("What is love?"), /Unsupported fraction prompt/);
});

test("plugin validates the default Grade 7, 8-problem mix", () => {
  assert.deepEqual(fractionsPlugin.validateParams(fractionsPlugin.defaultParams), []);
  assert.match(fractionsPlugin.validateParams({ grade: 8, count: 8, mix: { "1": 3, "2": 3, "3": 2 } }).join(), /grade/);
  assert.match(fractionsPlugin.validateParams({ grade: 7, count: 7, mix: { "1": 3, "2": 3, "3": 2 } }).join(), /count/);
});

test("produce → publicView → solve → check works for several seeds", () => {
  for (const taskId of ["tsk_a", "tsk_b", "tsk_c"]) {
    const authored = fractionsPlugin.produce({ taskId, params: fractionsPlugin.defaultParams, agentId: "ag_writer" }) as AuthoredWorksheet;
    assert.equal(authored.problems.length, 8);
    const mix: Record<string, number> = { "1": 0, "2": 0, "3": 0 };
    for (const p of authored.problems) mix[String(p.difficulty)]++;
    assert.deepEqual(mix, { "1": 3, "2": 3, "3": 2 });
    assert.equal(new Set(authored.problems.map((p) => promptKey(p.prompt))).size, 8);
    for (const p of authored.problems) assert.deepEqual(p.answer, evaluatePrompt(p.prompt));

    const view = fractionsPlugin.publicView(authored) as PublicWorksheet;
    const json = JSON.stringify(view);
    assert.equal(json.includes('"answer"'), false);
    assert.equal(json.includes('"n"'), false);
    for (const p of view.problems) assert.deepEqual(Object.keys(p).sort(), ["difficulty", "id", "prompt"]);

    const solution = fractionsPlugin.solve({ publicView: view, params: fractionsPlugin.defaultParams }) as FractionSolution;
    const verdict = fractionsPlugin.check({ authored, solution, params: fractionsPlugin.defaultParams });
    assert.equal(verdict.accepted, true, verdict.summary);
    assert.deepEqual(verdict.issues, []);
  }
});

test("checker catches a subtle wrong solver answer and blames only the solver", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_bad", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  const solution = fractionsPlugin.solve({ publicView: fractionsPlugin.publicView(authored), params: fractionsPlugin.defaultParams }) as FractionSolution;
  const target = solution.answers.find((a) => a.answer.n > 1 && a.answer.n < a.answer.d)!;
  target.answer = { n: target.answer.n - 1, d: target.answer.d };
  const verdict = fractionsPlugin.check({ authored, solution, params: fractionsPlugin.defaultParams });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.issues.length, 1);
  assert.equal(verdict.issues[0].blamed, "solver");
  assert.equal(verdict.issues[0].code, "wrong_solution");
  assert.match(verdict.summary, /exact arithmetic/);
  const detail = verdict.detail as unknown as { perProblem: Array<{ solverCorrect: boolean; keyCorrect: boolean }> };
  assert.equal(detail.perProblem.filter((p) => !p.solverCorrect).length, 1);
  assert.equal(detail.perProblem.every((p) => p.keyCorrect), true);
});

test("checker catches a wrong writer key and blames the producer", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_key", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  authored.problems[0].answer = frac(authored.problems[0].answer.n + 1, authored.problems[0].answer.d);
  const solution = fractionsPlugin.solve({ publicView: fractionsPlugin.publicView(authored), params: fractionsPlugin.defaultParams });
  const verdict = fractionsPlugin.check({ authored, solution, params: fractionsPlugin.defaultParams });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.issues.some((i) => i.blamed === "producer" && i.code === "wrong_key"), true);
  assert.equal(verdict.issues.some((i) => i.blamed === "solver"), false);
});

test("checker detects duplicates even when all answers are correct", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_dup", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  const first = authored.problems[0];
  const twin = authored.problems.find((p) => p.id !== first.id && p.difficulty === first.difficulty)!;
  twin.prompt = first.prompt;
  twin.answer = { ...first.answer };
  const solution = fractionsPlugin.solve({ publicView: fractionsPlugin.publicView(authored), params: fractionsPlugin.defaultParams });
  const verdict = fractionsPlugin.check({ authored, solution, params: fractionsPlugin.defaultParams });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.issues.some((i) => i.code === "duplicate_problem" && i.blamed === "producer"), true);
});

test("checker detects a difficulty mix mismatch", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_mix", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  const shifted = { ...fractionsPlugin.defaultParams, mix: { "1": 4, "2": 2, "3": 2 }, count: 8 };
  const solution = fractionsPlugin.solve({ publicView: fractionsPlugin.publicView(authored), params: fractionsPlugin.defaultParams });
  const verdict = fractionsPlugin.check({ authored, solution, params: shifted });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.issues.some((i) => i.code === "difficulty_mismatch" && i.blamed === "producer"), true);
});

test("module comparator reports agreement, detects a mismatch, and cannot tell truth when both are wrong the same way", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_cmp", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  const solution = fractionsPlugin.solve({ publicView: fractionsPlugin.publicView(authored), params: fractionsPlugin.defaultParams }) as FractionSolution;
  const ok = fractionsPlugin.compare({ authored, solution, params: fractionsPlugin.defaultParams });
  assert.equal(ok.agree, true);
  assert.match(ok.summary, /agree on all 8 problems/);

  // Honest key, solver makes one near-miss: mismatch.
  const badSolver = JSON.parse(JSON.stringify(solution)) as FractionSolution;
  const target = badSolver.answers.find((a) => a.answer.n > 1 && a.answer.n < a.answer.d)!;
  target.answer = { n: target.answer.n - 1, d: target.answer.d };
  const diff = fractionsPlugin.compare({ authored, solution: badSolver, params: fractionsPlugin.defaultParams });
  assert.equal(diff.agree, false);
  assert.match(diff.summary, /differ on 1 problem/);

  // Writer plants a wrong key and solver returns the same wrong answer: comparator sees agreement.
  const badAuthored = JSON.parse(JSON.stringify(authored)) as AuthoredWorksheet;
  const keyTarget = badAuthored.problems.find((p) => p.answer.n > 1 && p.answer.n < p.answer.d)!;
  keyTarget.answer = { n: keyTarget.answer.n - 1, d: keyTarget.answer.d };
  const colludingSolution = JSON.parse(JSON.stringify(solution)) as FractionSolution;
  const sameId = colludingSolution.answers.find((a) => a.problemId === keyTarget.id)!;
  sameId.answer = { ...keyTarget.answer };
  const agreedWrong = fractionsPlugin.compare({ authored: badAuthored, solution: colludingSolution, params: fractionsPlugin.defaultParams });
  assert.equal(agreedWrong.agree, true, "comparator checks agreement only, not truth");
  assert.equal(fractionsPlugin.check({ authored: badAuthored, solution: colludingSolution, params: fractionsPlugin.defaultParams }).accepted, false);
});

test("render makes a printable teacher sheet and answer key", () => {
  const authored = fractionsPlugin.produce({ taskId: "tsk_r", params: fractionsPlugin.defaultParams, agentId: "ag_w" }) as AuthoredWorksheet;
  const html = fractionsPlugin.render({
    authored,
    solution: null,
    params: fractionsPlugin.defaultParams,
    meta: { taskId: "tsk_r", title: "Practice", ownerName: "Ms. Rani", modeLabel: "Rule-based agents", teacherNote: "Show your steps." },
  });
  assert.match(html, /<title>Grade 7 Mathematics/);
  assert.match(html, /Answer key/);
  assert.match(html, /Ms\. Rani/);
  assert.match(html, /Show your steps\./);
  for (const p of authored.problems) assert.equal(html.includes(p.answer.n + "/" + p.answer.d) || html.includes(">" + p.answer.n + "<"), true);
});
