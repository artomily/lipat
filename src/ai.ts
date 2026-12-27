// Optional AI adapter. Without LIPAT_AI_API_KEY every agent is rule-based and
// every answer is computed locally. With a key, the model may only add a short
// teacher note to the worksheet. It never writes problems, solves them, or checks them.

export interface ModeInfo {
  aiEnabled: boolean;
  label: string;
  short: string;
  model?: string;
  provider?: string;
  envVar: string;
  explanation: string;
}

export interface TeacherNote {
  text: string;
  source: "rule" | "ai" | "fallback";
  error?: string;
}

export const RULE_NOTE =
  "Teacher tip: ask students to show each step, then use the answer key on the last page.";

export function modeFromEnv(env: NodeJS.ProcessEnv = process.env): ModeInfo {
  const key = (env.LIPAT_AI_API_KEY ?? "").trim();
  const model = (env.LIPAT_AI_MODEL ?? "gpt-4o-mini").trim();
  const baseUrl = (env.LIPAT_AI_BASE_URL ?? "https://api.openai.com/v1").trim().replace(/\/+$/, "");
  if (!key) {
    return {
      aiEnabled: false,
      label: "Rule-based agents · no API key",
      short: "Rule-based",
      envVar: "LIPAT_AI_API_KEY",
      explanation:
        "No model is called. Problems, answers and checks come from deterministic local rules and exact fraction arithmetic.",
    };
  }
  return {
    aiEnabled: true,
    label: "Rule-based math + optional AI teacher note",
    short: "Rule-based + AI note",
    model,
    provider: baseUrl,
    envVar: "LIPAT_AI_API_KEY",
    explanation:
      "A model may write one short teacher note for the finished worksheet. Problems, answers and all checking remain rule-based and exact.",
  };
}

export async function makeTeacherNote(
  env: NodeJS.ProcessEnv,
  ctx: { title: string; grade: number; count: number },
): Promise<TeacherNote> {
  const mode = modeFromEnv(env);
  if (!mode.aiEnabled) return { text: RULE_NOTE, source: "rule" };

  const key = (env.LIPAT_AI_API_KEY ?? "").trim();
  const baseUrl = (env.LIPAT_AI_BASE_URL ?? "https://api.openai.com/v1").trim().replace(/\/+$/, "");
  const model = (env.LIPAT_AI_MODEL ?? "gpt-4o-mini").trim();
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 80,
        messages: [
          {
            role: "system",
            content:
              "You write one short, friendly note for a Grade 7 math teacher. Reply with one sentence of at most 28 words. Do not give answers.",
          },
          {
            role: "user",
            content: `Write a teacher tip for a ${ctx.grade}th-grade fractions worksheet with ${ctx.count} problems called "${ctx.title}".`,
          },
        ],
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content ?? "";
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text) throw new Error("empty model response");
    return { text: text.slice(0, 240), source: "ai" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown AI adapter error";
    // Never include request headers or the key in an error string.
    return { text: RULE_NOTE, source: "fallback", error: message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]") };
  }
}
