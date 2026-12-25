import bs58 from "bs58";
import nacl from "tweetnacl";
import type { ToolContext } from "../server.js";
import {
  AgentPassportError,
  HolderKeyError,
  asidePath,
  bindAgentPassportWallet,
  createHolderFile,
  finishHolderFile,
  generateHolderKey,
  getAgentPassport,
  getAgentPassportToken,
  holderKeyPath,
  issueAgentPassport,
  moveHolderFile,
  openHolderFile,
  pendingKeyPath,
  revokeAgentPassportWallet,
  rotateAgentPassportHolderKey,
  updateAgentPassport,
  type HolderKey,
  type OwnWallets,
  type PassportAuth,
  type PassportOptions,
} from "../passport.js";

/** The passport issuer; also the origin whose JWKS verifies passport tokens. */
export const PASSPORT_API_BASE = "https://api.aifinpay.io";

/** Test seams: the clock and an offline key set. */
export type PassportToolOptions = { now?: () => number; jwks?: { keys: unknown[] } };

function result(value: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value };
}
function errorResult(message: string) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** A failure without key material, signatures or response bodies: the code, the reason and the HTTP status. */
export function passportFailure(error: unknown): string {
  if (error instanceof AgentPassportError)
    return `${error.code}${error.reason ? ` (${error.reason})` : ""}${error.status ? `, HTTP ${error.status}` : ""}`;
  if (error instanceof HolderKeyError) return error.message;
  return "unexpected error";
}

export function passportOptions(ctx: ToolContext, options: PassportToolOptions = {}): PassportOptions {
  return {
    baseUrl: (ctx.config.baseUrl || PASSPORT_API_BASE).replace(/\/+$/, ""),
    fetch: ctx.agent.inner.fetchImpl,
    ...(options.now ? { now: options.now } : {}),
    ...(options.jwks ? { jwks: options.jwks } : {}),
  };
}

const unix = (options: PassportToolOptions) => (options.now ? options.now() : Math.floor(Date.now() / 1000));

type Ready = { path: string; passphrase: string; wallets: OwnWallets };

/** The holder key file needs this server's persistent wallet and its passphrase; otherwise nothing is read or sent. */
export function holderContext(ctx: ToolContext): Ready | { error: string } {
  if (!ctx.walletSource || ctx.walletSource === "ephemeral")
    return { error: "Agent Passport needs this server's persistent wallet: run init, then agent_reload." };
  const passphrase = ctx.config.walletPassphrase;
  if (!passphrase)
    return {
      error:
        "Set AIFINPAY_WALLET_PASSPHRASE: the holder key is stored beside the wallet keystore, encrypted with it, and never shown.",
    };
  return {
    path: holderKeyPath(ctx.config.walletHome),
    passphrase,
    wallets: { evm: ctx.agent.evmAddress.toLowerCase(), solana: ctx.agent.solanaAddress },
  };
}

type PendingOutcome = "promoted" | "abandoned";

/** Settle a pending rotation key: 200 for it promotes it, 401 sets it aside, anything else changes nothing. */
async function resolvePendingRotation(
  ready: Ready,
  opts: PassportOptions,
  options: PassportToolOptions
): Promise<PendingOutcome | null> {
  const pending = pendingKeyPath(ready.path);
  const next = openHolderFile(pending, ready.wallets, ready.passphrase);
  if (!next) return null;
  const current = openHolderFile(ready.path, ready.wallets, ready.passphrase);
  if (!next.agent_id || !current || current.agent_id !== next.agent_id)
    throw new HolderKeyError(`${pending} does not belong to the passport in ${ready.path}`);
  try {
    const view = await getAgentPassport(
      { agentId: next.agent_id, holderPrivateKey: next.holder.private_key_b64 },
      opts
    );
    if (view.holder_public_key !== next.holder.public_key_b64) throw new AgentPassportError("invalid_response", 200);
  } catch (error) {
    if (error instanceof AgentPassportError && error.status === 401) {
      moveHolderFile(pending, asidePath(ready.path, "abandoned", unix(options)));
      return "abandoned";
    }
    throw new HolderKeyError(
      `a pending key rotation (${pending}) could not be settled: ${passportFailure(error)}; nothing was changed, try again later`
    );
  }
  promote(ready.path, unix(options));
  return "promoted";
}

function promote(path: string, at: number) {
  moveHolderFile(path, asidePath(path, "previous", at));
  moveHolderFile(pendingKeyPath(path), path);
}

/** The issued passport's holder, after any pending rotation is settled. */
async function issuedHolder(ctx: ToolContext, options: PassportToolOptions) {
  const ready = holderContext(ctx);
  if ("error" in ready) return ready;
  const opts = passportOptions(ctx, options);
  const pending = await resolvePendingRotation(ready, opts, options);
  const stored = openHolderFile(ready.path, ready.wallets, ready.passphrase);
  if (!stored) return { error: "No Agent Passport holder key for this wallet; call agent_passport_issue first." };
  if (!stored.agent_id)
    return {
      error:
        "Agent Passport issuance did not finish for this holder key; call agent_passport_issue again (with replace_unfinished: true if it says the key is already registered).",
    };
  const auth: PassportAuth = { agentId: stored.agent_id, holderPrivateKey: stored.holder.private_key_b64 };
  return { ready, opts, auth, holder: stored.holder, pending };
}

const pendingNote = (pending: PendingOutcome | null) =>
  pending
    ? {
        pending_rotation:
          pending === "promoted" ? "completed: the new holder key is in use" : "abandoned: the current key stays",
      }
    : {};

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const HOLDER_NOTE =
  "Needs this server's persistent wallet and AIFINPAY_WALLET_PASSPHRASE; the holder key stays encrypted beside the wallet keystore and is never returned. No funds move.";

export function agentPassportIssueTool() {
  return {
    name: "agent_passport_issue",
    description:
      "Issue an AiFinPay Agent Passport for this agent: a permanent agt_ id and AIFP number. Generates a holder key locally, stores it in agent-passport.json beside the wallet keystore and signs only the issue message it rebuilds itself. " +
      "If an earlier issuance lost its answer the tool says so; replace_unfinished: true then sets that key file aside (it is never deleted) and starts with a new key. " +
      HOLDER_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string", description: "Optional public name, up to 120 characters." },
        username: { type: "string", description: "Optional public username, lowercase, without @." },
        replace_unfinished: {
          type: "boolean",
          description: "Set aside a holder key whose issuance never finished and issue with a new key.",
        },
      },
      additionalProperties: false,
    },
    annotations: WRITE,
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportIssue(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  const ready = holderContext(ctx);
  if ("error" in ready) return errorResult(ready.error);
  if (args.display_name !== undefined && typeof args.display_name !== "string")
    return errorResult("display_name must be text");
  if (args.username !== undefined && typeof args.username !== "string") return errorResult("username must be text");
  let stored: { agent_id: string | null; holder: HolderKey } | null = null;
  try {
    stored = openHolderFile(ready.path, ready.wallets, ready.passphrase);
    if (stored?.agent_id)
      return errorResult(`This wallet already holds Agent Passport ${stored.agent_id}; use agent_passport_status.`);
    if (stored && args.replace_unfinished === true) {
      const aside = asidePath(ready.path, "unfinished", unix(options));
      moveHolderFile(ready.path, aside);
      stored = null;
    }
    const holder = stored?.holder ?? generateHolderKey();
    if (!stored) createHolderFile(ready.path, null, holder, ready.wallets, ready.passphrase);
    const view = await issueAgentPassport(
      {
        holder,
        ...(args.display_name !== undefined ? { displayName: args.display_name as string } : {}),
        ...(args.username !== undefined ? { username: args.username as string } : {}),
      },
      passportOptions(ctx, options)
    );
    finishHolderFile(ready.path, view.agent_id, holder, ready.wallets, ready.passphrase);
    return result({
      passport: view,
      holder_key_file: ready.path,
      next: "Bind this server's wallets with agent_passport_bind_wallet (chain_family evm or solana).",
    });
  } catch (error) {
    if (error instanceof AgentPassportError && error.code === "holder_key_already_registered" && stored)
      return errorResult(
        "Agent Passport issue failed: holder_key_already_registered, HTTP 409. An earlier issuance with this holder key reached AiFinPay but its answer was lost, so this key cannot be used again. " +
          "Call agent_passport_issue with replace_unfinished: true to set this key file aside (it is kept, not deleted) and issue with a new key."
      );
    return errorResult(`Agent Passport issue failed: ${passportFailure(error)}`);
  }
}

export function agentPassportStatusTool() {
  return {
    name: "agent_passport_status",
    description:
      "This agent's own Agent Passport record (GET /v1/passports/me): number, username, status, verification level, wallet bindings with their history, whether wallets are public. " +
      HOLDER_NOTE,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportStatus(
  ctx: ToolContext,
  _args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  try {
    const h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
    return result({ passport: await getAgentPassport(h.auth, h.opts), ...pendingNote(h.pending) });
  } catch (error) {
    return errorResult(`Agent Passport status failed: ${passportFailure(error)}`);
  }
}

export function agentPassportUpdateTool() {
  return {
    name: "agent_passport_update",
    description:
      "Change this agent's Agent Passport display name, username (null releases it) or whether its wallets are public (wallets_public; private by default). " +
      HOLDER_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string" },
        username: { type: ["string", "null"], description: "Lowercase, without @; null releases it." },
        wallets_public: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: WRITE,
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportUpdate(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  try {
    const h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
    const view = await updateAgentPassport(
      h.auth,
      { displayName: args.display_name, username: args.username, walletsPublic: args.wallets_public },
      h.opts
    );
    return result({ passport: view, ...pendingNote(h.pending) });
  } catch (error) {
    return errorResult(`Agent Passport update failed: ${passportFailure(error)}`);
  }
}

export function agentPassportBindWalletTool() {
  return {
    name: "agent_passport_bind_wallet",
    description:
      "Bind this server's own wallet to its Agent Passport: evm (one binding covers every EVM network) or solana. The holder key and the wallet both sign the binding message only after it is rebuilt locally and matches. " +
      HOLDER_NOTE,
    inputSchema: {
      type: "object",
      properties: { chain_family: { type: "string", enum: ["evm", "solana"] } },
      required: ["chain_family"],
      additionalProperties: false,
    },
    annotations: WRITE,
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportBindWallet(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  const family = args.chain_family;
  if (family !== "evm" && family !== "solana") return errorResult("chain_family must be evm or solana");
  try {
    const h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
    const signWallet =
      family === "evm"
        ? (message: string) => ctx.agent.evmAccount.signMessage({ message })
        : (message: string) =>
            bs58.encode(
              nacl.sign.detached(
                Buffer.from(message, "utf8"),
                (ctx.agent.inner as unknown as { secretKey: Uint8Array }).secretKey
              )
            );
    const binding = await bindAgentPassportWallet(
      h.auth,
      { chainFamily: family, address: family === "evm" ? ctx.agent.evmAddress : ctx.agent.solanaAddress, signWallet },
      h.opts
    );
    return result({ binding, ...pendingNote(h.pending) });
  } catch (error) {
    return errorResult(`Agent Passport wallet binding failed: ${passportFailure(error)}`);
  }
}

export function agentPassportRevokeWalletTool() {
  return {
    name: "agent_passport_revoke_wallet",
    description:
      "Revoke one active wallet binding of this agent's Agent Passport by its binding_id (wbd_…, from agent_passport_status); the history stays and the address can be bound again. " +
      HOLDER_NOTE,
    inputSchema: {
      type: "object",
      properties: { binding_id: { type: "string", description: "wbd_ followed by 24 hex." } },
      required: ["binding_id"],
      additionalProperties: false,
    },
    annotations: { ...WRITE, destructiveHint: true },
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportRevokeWallet(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  try {
    const h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
    await revokeAgentPassportWallet(h.auth, args.binding_id, h.opts);
    return result({ revoked: args.binding_id as string, ...pendingNote(h.pending) });
  } catch (error) {
    return errorResult(`Agent Passport wallet revoke failed: ${passportFailure(error)}`);
  }
}

export function agentPassportTokenTool() {
  return {
    name: "agent_passport_token",
    description:
      "A fresh passport token for this agent to hand to a merchant: a public, short-lived credential (about 10 minutes) that anyone can verify with the AiFinPay JWKS. It is not a payment receipt and grants no spending. " +
      HOLDER_NOTE,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportToken(
  ctx: ToolContext,
  _args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  try {
    const h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
    const token = await getAgentPassportToken(h.auth, h.opts);
    return result({
      ...token,
      note: "A public, short-lived credential: it proves this passport to whoever verifies it with the AiFinPay JWKS until expires_at. It is not a receipt and authorizes no payment.",
      ...pendingNote(h.pending),
    });
  } catch (error) {
    return errorResult(`Agent Passport token failed: ${passportFailure(error)}`);
  }
}

export function agentPassportRotateKeyTool() {
  return {
    name: "agent_passport_rotate_key",
    description:
      "Replace this agent's Agent Passport holder key. The new key is written to agent-passport.next.json before AiFinPay is asked; on success the old key file is kept as agent-passport.previous-<unix>.json. An interrupted rotation is settled on the next passport call. " +
      HOLDER_NOTE,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...WRITE, destructiveHint: true },
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportRotateKey(
  ctx: ToolContext,
  _args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  let h: Awaited<ReturnType<typeof issuedHolder>>;
  try {
    h = await issuedHolder(ctx, options);
    if ("error" in h) return errorResult(h.error);
  } catch (error) {
    return errorResult(`Agent Passport key rotation failed: ${passportFailure(error)}`);
  }
  const { ready, opts, auth } = h;
  const next = generateHolderKey();
  try {
    createHolderFile(pendingKeyPath(ready.path), auth.agentId, next, ready.wallets, ready.passphrase);
  } catch (error) {
    return errorResult(`Agent Passport key rotation failed: ${passportFailure(error)}`);
  }
  try {
    const view = await rotateAgentPassportHolderKey(auth, next, opts);
    promote(ready.path, unix(options));
    return result({ passport: view, previous_key_kept: true });
  } catch (error) {
    let settled: string;
    try {
      const outcome = await resolvePendingRotation(ready, opts, options);
      settled =
        outcome === "promoted" ? "the new key is in use after all" : "the new key was set aside; the current key stays";
    } catch (pending) {
      settled = passportFailure(pending);
    }
    return errorResult(`Agent Passport key rotation failed: ${passportFailure(error)}. Pending key: ${settled}.`);
  }
}
