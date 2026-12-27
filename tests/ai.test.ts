import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { makeTeacherNote, modeFromEnv, RULE_NOTE } from "../src/ai.ts";

const DUMMY_KEY = "test-dummy-key-not-a-real-secret";

async function withServer(handler: (status: number, body: string) => { status: number; body: string }, run: (baseUrl: string, seen: Array<{ auth?: string; body: string }>) => Promise<void>): Promise<void> {
  const seen: Array<{ auth?: string; body: string }> = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body });
      const out = handler(0, body);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(out.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("without a key the mode is clearly labelled rule-based and no model is called", async () => {
  const env: NodeJS.ProcessEnv = { LIPAT_AI_BASE_URL: "http://127.0.0.1:1" };
  const mode = modeFromEnv(env);
  assert.equal(mode.aiEnabled, false);
  assert.match(mode.label, /Rule-based agents/);
  assert.match(mode.label, /no API key/);
  assert.doesNotMatch(mode.label, /^AI-assisted/);
  const note = await makeTeacherNote(env, { title: "Fractions", grade: 7, count: 8 });
  assert.equal(note.source, "rule");
  assert.equal(note.text, RULE_NOTE);
});

test("with a key the optional adapter may only add a teacher note; model and bearer are sent to the configured provider", async () => {
  await withServer(
    () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "  Encourage   students to explain each step aloud.  " } }] }) }),
    async (baseUrl, seen) => {
      const env: NodeJS.ProcessEnv = {
        LIPAT_AI_API_KEY: DUMMY_KEY,
        LIPAT_AI_BASE_URL: baseUrl,
        LIPAT_AI_MODEL: "test-model",
      };
      const mode = modeFromEnv(env);
      assert.equal(mode.aiEnabled, true);
      assert.match(mode.label, /Rule-based math \+ optional AI teacher note/);
      const note = await makeTeacherNote(env, { title: "Fraction Practice", grade: 7, count: 8 });
      assert.equal(note.source, "ai");
      assert.equal(note.text, "Encourage students to explain each step aloud.");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].auth, `Bearer ${DUMMY_KEY}`);
      const payload = JSON.parse(seen[0].body) as { model: string; messages: unknown[] };
      assert.equal(payload.model, "test-model");
      assert.equal(payload.messages.length, 2);
    },
  );
});

test("provider failure falls back to the rule-based note and never leaks the key", async () => {
  await withServer(
    () => ({ status: 503, body: JSON.stringify({ error: "down" }) }),
    async (baseUrl) => {
      const env: NodeJS.ProcessEnv = { LIPAT_AI_API_KEY: DUMMY_KEY, LIPAT_AI_BASE_URL: baseUrl, LIPAT_AI_MODEL: "test-model" };
      const note = await makeTeacherNote(env, { title: "Fraction Practice", grade: 7, count: 8 });
      assert.equal(note.source, "fallback");
      assert.equal(note.text, RULE_NOTE);
      assert.match(note.error ?? "", /HTTP 503/);
      assert.equal((note.error ?? "").includes(DUMMY_KEY), false);
    },
  );
});
