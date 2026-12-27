// Identity and signed messages: owner-signed membership, Ed25519 envelopes,
// replay/expiry checks, and attribution when someone signs as another agent.
import {
  agentIdFromPublicKey,
  canonical,
  canonicalHash,
  generateKeyPair,
  ownerIdFromPublicKey,
  signEnvelope,
  signObject,
  verifyEnvelopeSignature,
  verifyObject,
  type KeyPair,
  type SignedEnvelope,
} from "./crypto.ts";
import type { Network, RegisterAgentInput } from "./network.ts";
import type { AgentRecord, DeliveryFail, DeliveryResult, OwnerAuthorization, OwnerRecord, Skill } from "./types.ts";
import { PolicyError } from "./errors.ts";
import { deepFreeze, toPlain } from "./plain.ts";

export interface OwnerAuthPayload {
  ownerId: string;
  agentId: string;
  agentName: string;
  agentPublicKey: string;
  skills: Skill[];
  permissions: string[];
  issuedAt: number;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Short key fingerprint shown beside every display name: "ag_1a2b3c4d" / "own_9f8e7d6c". */
export function shortFingerprint(id: string): string {
  const idx = id.indexOf("_");
  if (idx < 0) return id.slice(0, 12);
  return `${id.slice(0, idx + 1)}${id.slice(idx + 1, idx + 9)}`;
}

export function agentFingerprint(agentId: string): string {
  return shortFingerprint(agentId);
}

export function ownerFingerprint(ownerId: string): string {
  return shortFingerprint(ownerId);
}

export function duplicateAgentNames(net: Network, agentId: string): string[] {
  const agent = net.agents.get(agentId);
  if (!agent) return [];
  const key = normalizeName(agent.name);
  return [...net.agents.values()].filter((a) => normalizeName(a.name) === key).map((a) => a.id);
}

export function duplicateOwnerNames(net: Network, ownerId: string): string[] {
  const owner = net.owners.get(ownerId);
  if (!owner) return [];
  const key = normalizeName(owner.name);
  return [...net.owners.values()].filter((o) => normalizeName(o.name) === key).map((o) => o.id);
}

function logNameCollision(net: Network, kind: "agent" | "owner", label: string, ids: string[]): void {
  const list = ids.map((id) => `${net.agents.get(id)?.name ?? net.owners.get(id)?.name ?? "?"} (${shortFingerprint(id)})`).join(", ");
  net.log(
    kind === "agent" ? "identity.name_collision" : "identity.owner_name_collision",
    { name: "Network" },
    `Display-name collision: ${kind} name “${label}” is used by ${ids.length} different keys: ${list}`,
    "Display names are labels, never identity. Always show the key fingerprint beside the name; these accounts are different keys.",
    undefined,
    { kind, label, ids: [...ids] },
  );
}

function payloadOf(auth: OwnerAuthorization): OwnerAuthPayload {
  return {
    ownerId: auth.ownerId,
    agentId: auth.agentId,
    agentName: auth.agentName,
    agentPublicKey: auth.agentPublicKey,
    skills: auth.skills,
    permissions: auth.permissions,
    issuedAt: auth.issuedAt,
  };
}

export function registerOwner(net: Network, name: string, silent = false): OwnerRecord {
  const keys = generateKeyPair();
  const owner: OwnerRecord = {
    id: ownerIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    createdAt: net.now(),
  };
  if (net.owners.has(owner.id) || net.agents.has(owner.id)) throw new PolicyError("Owner ID collision");
  net.owners.set(owner.id, owner);
  if (!silent) {
    net.log(
      "owner.registered",
      { id: owner.id, name },
      `Owner registered: ${name} (${shortFingerprint(owner.id)})`,
      "A person or organisation needs a key pair to own agents and sign task evidence.",
      undefined,
      { ownerId: owner.id, fingerprint: ownerFingerprint(owner.id) },
    );
  }
  const sameName = duplicateOwnerNames(net, owner.id);
  if (sameName.length > 1) logNameCollision(net, "owner", name, sameName);
  return owner;
}

/**
 * Owner-side step: sign an authorization for an agent's public key.
 * In a real deployment this runs in the owner's wallet, never on the network server.
 */
export function authorizeAgent(
  net: Network,
  ownerId: string,
  info: { name: string; publicKey: string; skills: Skill[]; permissions: string[] },
): OwnerAuthorization {
  const owner = net.owners.get(ownerId);
  if (!owner) throw new PolicyError("Unknown owner");
  const payload: OwnerAuthPayload = {
    ownerId,
    agentId: agentIdFromPublicKey(info.publicKey),
    agentName: info.name,
    agentPublicKey: info.publicKey,
    skills: info.skills.map((s) => ({ id: s.id, level: s.level })),
    permissions: [...new Set(info.permissions)],
    issuedAt: net.now(),
  };
  return { ...payload, signature: signObject(owner.privateKey, payload) };
}

/** Anyone can check this proof with public data only. */
export function verifyOwnerAuthorization(net: Network, auth: OwnerAuthorization): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const owner = net.owners.get(auth.ownerId);
  if (!owner) reasons.push("unknown owner");
  if (auth.agentId !== agentIdFromPublicKey(auth.agentPublicKey)) reasons.push("agent ID does not match the agent public key");
  if (owner && !verifyObject(owner.publicKey, payloadOf(auth), auth.signature)) reasons.push("owner signature is missing or invalid");
  return { ok: reasons.length === 0, reasons };
}

/**
 * Register an agent. An owner-signed membership proof is REQUIRED and must match
 * the exact agent key, name, skills and permissions. Knowing an owner's public ID
 * is not enough to register under that owner.
 */
export function registerAgent(net: Network, input: RegisterAgentInput, keys: KeyPair, authorization?: OwnerAuthorization): AgentRecord {
  if (!net.owners.has(input.ownerId)) throw new PolicyError(`Unknown owner ${input.ownerId}`);
  if (!authorization) {
    throw new PolicyError("Owner membership proof required: registration needs a profile signed by the owner's private key.");
  }
  const proof = verifyOwnerAuthorization(net, authorization);
  if (!proof.ok) throw new PolicyError(`Owner membership proof rejected: ${proof.reasons.join("; ")}.`);
  const agentId = agentIdFromPublicKey(keys.publicKey);
  const profilePermissions = [...new Set(input.permissions)];
  const authPermissions = [...new Set(authorization.permissions)].sort();
  if (authorization.ownerId !== input.ownerId) throw new PolicyError("Owner membership proof is for a different owner.");
  if (authorization.agentId !== agentId || authorization.agentPublicKey !== keys.publicKey) {
    throw new PolicyError("Owner membership proof was issued for a different agent key.");
  }
  if (authorization.agentName !== input.name) throw new PolicyError("Owner membership proof has a different agent name.");
  if (canonical(authorization.skills) !== canonical(input.skills)) throw new PolicyError("Owner membership proof has different skills.");
  if (canonical(authPermissions) !== canonical(profilePermissions.slice().sort())) {
    throw new PolicyError("Owner membership proof has different permissions.");
  }
  if (net.agents.has(agentId) || net.owners.has(agentId)) throw new PolicyError("Agent ID collision");
  if (new Set(input.skills.map((s) => s.id)).size !== input.skills.length) throw new PolicyError("Duplicate skill in profile");

  const agent: AgentRecord = {
    id: agentId,
    name: input.name,
    ownerId: input.ownerId,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    skills: input.skills.map((s) => ({ id: s.id, level: s.level })),
    permissions: profilePermissions,
    kind: input.kind ?? "rule-based",
    bio: input.bio ?? "",
    color: input.color ?? ["#c6553d", "#2f6f6b", "#8a6a2f", "#47618f", "#7d4d86", "#3f7a52"][net.agents.size % 6],
    createdAt: net.now(),
    stopped: false,
    busyTaskId: null,
    behavior: input.behavior,
    attackRole: input.attackRole,
    ownerAuthorization: authorization,
  };
  net.agents.set(agentId, agent);
  const owner = net.owners.get(agent.ownerId)!;
  net.log(
    "agent.registered",
    { id: agentId, name: agent.name },
    `Agent registered: ${agent.name} (${agentFingerprint(agentId)}) under ${owner.name} (${ownerFingerprint(owner.id)})`,
    "The owner's private key signed this membership proof. The agent ID is derived from the agent's Ed25519 public key.",
    undefined,
    { agentId, fingerprint: agentFingerprint(agentId), ownerId: agent.ownerId, ownerFingerprint: ownerFingerprint(owner.id), skills: agent.skills, permissions: agent.permissions, kind: agent.kind, ownerSignature: authorization.signature.slice(0, 16) + "…" },
  );
  const sameName = duplicateAgentNames(net, agentId);
  if (sameName.length > 1) logNameCollision(net, "agent", agent.name, sameName);
  return agent;
}

/** Convenience for an owner creating its own agent: sign the proof, then register. */
export function addAgent(net: Network, ownerId: string, input: Omit<RegisterAgentInput, "ownerId">, keys: KeyPair = generateKeyPair()): AgentRecord {
  const authorization = authorizeAgent(net, ownerId, { name: input.name, publicKey: keys.publicKey, skills: input.skills, permissions: input.permissions });
  return registerAgent(net, { ...input, ownerId }, keys, authorization);
}

export function sendMessage(
  net: Network,
  agentId: string,
  type: string,
  body: unknown,
  options: { now?: number; ttlMs?: number } = {},
): DeliveryResult {
  const agent = net.agents.get(agentId);
  if (!agent) return { ok: false, code: "unknown_agent", error: "Unknown agent" };
  // Boundary rule: copy the body into plain data and freeze it BEFORE signing.
  // Getters run once here; signing, verification and every later read use this snapshot.
  let plainBody: unknown;
  try {
    plainBody = deepFreeze(toPlain(body));
  } catch (error) {
    return { ok: false, code: "malformed", error: `Message body is not plain data: ${error instanceof Error ? error.message : "invalid value"}` };
  }
  const envelope = signEnvelope(agent.privateKey, {
    from: agentId,
    type,
    body: plainBody,
    now: options.now ?? net.now(),
    ttlMs: options.ttlMs ?? 2 * 60 * 1000,
  });
  return net.deliver(envelope);
}

function isEnvelope(v: unknown): v is SignedEnvelope {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.from === "string" &&
    typeof r.type === "string" &&
    typeof r.nonce === "string" &&
    typeof r.sig === "string" &&
    typeof r.iat === "number" &&
    Number.isFinite(r.iat) &&
    typeof r.exp === "number" &&
    Number.isFinite(r.exp) &&
    "body" in r
  );
}

export type MessageCheck = { ok: true; agent: AgentRecord; hash: string } | { ok: false; result: DeliveryFail };

/**
 * First half of deliver(): syntax, time window, nonce replay, Ed25519 signature,
 * impersonation attribution and stop flag. No business logic lives here.
 */
export function verifyMessage(net: Network, envelope: SignedEnvelope): MessageCheck {
  if (!isEnvelope(envelope)) return { ok: false, result: { ok: false, code: "malformed", error: "Envelope is missing required fields." } };
  const fromAgent = net.agents.get(envelope.from);
  if (!fromAgent) return { ok: false, result: { ok: false, code: "unknown_agent", error: "No registered agent owns that ID." } };
  const now = net.now();

  if (envelope.exp <= now) {
    net.security.push({ at: now, kind: "expired", targetId: envelope.from, detail: `expired ${envelope.type}`, envelopeHash: canonicalHash(envelope) });
    return { ok: false, result: { ok: false, code: "expired", error: "Message has expired." } };
  }
  if (envelope.iat > now + 30_000) return { ok: false, result: { ok: false, code: "not_yet_valid", error: "Message is issued in the future." } };
  if (envelope.exp - envelope.iat > 10 * 60 * 1000) return { ok: false, result: { ok: false, code: "too_long_lived", error: "Message lifetime is longer than 10 minutes." } };
  if (envelope.nonce.length < 12) return { ok: false, result: { ok: false, code: "malformed", error: "Nonce is too short." } };

  if (!verifyEnvelopeSignature(envelope, fromAgent.publicKey)) {
    // Not signed by the claimed sender. Try to attribute the signature to a registered key.
    const signer = [...net.agents.values()].find((a) => verifyEnvelopeSignature(envelope, a.publicKey));
    const envHash = canonicalHash(envelope);
    if (!signer) {
      net.security.push({ at: now, kind: "unattributed", targetId: envelope.from, detail: `forged "${envelope.type}"`, envelopeHash: envHash });
      net.log(
        "security.unattributed",
        { name: "Unverified signer" },
        `Rejected an unsigned/forged "${envelope.type}" claiming to be ${fromAgent.name}`,
        "No registered public key verifies this signature. The sender has no valid identity, so there is no reputation ledger to penalise. The victim is untouched.",
      );
      return {
        ok: false,
        result: { ok: false, code: "bad_signature_unattributed", error: "Signature does not match any registered identity.", attributed: false },
      };
    }
    if (net.usedNonces.has(envelope.nonce)) {
      return { ok: false, result: { ok: false, code: "replay", error: "Nonce was already used." } };
    }
    net.usedNonces.set(envelope.nonce, { from: signer.id, at: now });
    if (signer.id !== envelope.from) {
      net.security.push({ at: now, kind: "impersonation", actorId: signer.id, targetId: envelope.from, detail: `signed "${envelope.type}" as ${fromAgent.name}`, envelopeHash: envHash });
      net.log(
        "security.impersonation",
        { id: signer.id, name: signer.name },
        `Impersonation blocked: ${signer.name} signed as ${fromAgent.name}`,
        `${signer.name}'s key signed a "${envelope.type}" envelope claiming to be ${fromAgent.name}. The signature fails against the victim's key but verifies against the attacker's registered key, so the attacker is penalised and the victim is not.`,
        undefined,
        { attackerId: signer.id, victimId: fromAgent.id, envelopeHash: envHash },
      );
      net.addDemerit(signer.id, 3, `Impersonated ${fromAgent.name} in a signed "${envelope.type}" message`, undefined);
      return {
        ok: false,
        result: {
          ok: false,
          code: "impersonation",
          error: `Signature belongs to ${signer.name}, not ${fromAgent.name}. Attack attributed and penalised.`,
          actorId: signer.id,
          attributed: true,
        },
      };
    }
  }

  if (net.usedNonces.has(envelope.nonce)) {
    net.security.push({ at: now, kind: "replay", actorId: envelope.from, detail: `replayed "${envelope.type}"`, envelopeHash: canonicalHash(envelope) });
    return { ok: false, result: { ok: false, code: "replay", error: "Nonce was already used. Replay rejected." } };
  }
  net.usedNonces.set(envelope.nonce, { from: envelope.from, at: now });
  const hash = canonicalHash(envelope);

  if (fromAgent.stopped) {
    return { ok: false, result: { ok: false, code: "agent_stopped", error: `${fromAgent.name} is stopped by a human and cannot send messages.` } };
  }
  return { ok: true, agent: fromAgent, hash };
}
