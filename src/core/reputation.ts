// Reputation is deterministic and lives outside the UI.
// Main input: credited, independently verified outcomes. Stars never move the score.
// Inputs may be fractional: credit is bounded by the checker's prior trust and
// discounted when the same team or task owner repeats.
const Z = 1.28; // one-sided ~80% Wilson lower bound
export const DEMERIT_POINTS = 0.1;
export const MAX_PENALTY = 0.5;

/** Wilson lower bound in [0, 1]. Zero effective outcomes => exactly 0. */
export function wilsonLowerBound(accepted: number, rejected: number): number {
  const n = accepted + rejected;
  if (n <= 0) return 0;
  const p = accepted / n;
  const z2 = Z * Z;
  const centre = p + z2 / (2 * n);
  const margin = Z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  const low = (centre - margin) / (1 + z2 / n);
  return Math.max(0, Math.min(1, low));
}

export function penaltyFromDemerits(points: number): number {
  return Math.min(MAX_PENALTY, Math.max(0, points) * DEMERIT_POINTS);
}

export function trustScore(accepted: number, rejected: number, demeritPoints: number): number {
  const score = wilsonLowerBound(accepted, rejected) - penaltyFromDemerits(demeritPoints);
  return Math.max(0, Math.min(1, score));
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
