import bs58 from "bs58";
import nacl from "tweetnacl";
import type { ToolContext } from "../server.js";
import { apiUrl } from "../api.js";
import {
  AGENT_ID_RE,
  EVM_PASSPORT_NETWORKS,
  HolderKeyError,
  checkPassport,
  checkedBindingChallenge,
  createHolderFile,
  finishHolderFile,
  generateHolderKey,
  holderKeyPath,
  issueMessage,
  normalizeOwnWallet,
  openHolderFile,
  signHolder,
  walletChallengeRequestMessage,
  type IssuerKey,
} from "../passport.js";

const DEFAULT_BASE = "https://aifinpay.io";

/** Test seams: issuer keys to trust instead of the pinned ones, and the clock. */
export type PassportToolOptions = { trusted?: readonly IssuerKey[]; now?: () => number };

function result(value: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value };
}
function errorResult(message: string) {
  return { isError: true, content: [{ type: "text", text: message }] };
}
const clock = (options: PassportToolOptions) => (options.now ?? (() => Math.floor(Date.now() / 1000)))();

async function post(ctx: ToolContext, path: string, body: unknown) {
  const base = String(ctx.config.baseUrl || DEFAULT_BASE).replace(/\/$/, "");
  const response = await ctx.agent.inner.fetchImpl(apiUrl(base, path), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer: any = await response.json().catch(() => null);
  if (!response.ok) {
    const code = answer && typeof answer === "object" && typeof answer.error === "string" ? answer.error : undefined;
    throw new Error(code ? `${code} (HTTP ${response.status})` : `HTTP ${response.status}`);
  }
  return answer;
}

function holderContext(ctx: ToolContext) {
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
    wallets: { evm: ctx.agent.evmAddress, solana: ctx.agent.solanaAddress },
  };
}

function publicWallets(passport: any) {
  return (passport.wallets as any[]).map((w) => ({
    network: w.network,
    address: w.address,
    chain_ref: w.chain_ref,
    status: w.status,
    is_primary: w.is_primary,
  }));
}

export function agentPassportIssueTool() {
  return {
    name: "agent_passport_issue",
    description:
      "Issue an AiFinPay Agent Passport for this agent: a permanent agent id and AIFP number that its wallets can then be bound to with agent_passport_bind_wallet. " +
      "Generates a holder key locally and stores it beside the wallet keystore, encrypted with AIFINPAY_WALLET_PASSPHRASE; the key is never returned or sent. One passport per wallet. No funds move.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string", description: "Optional public name shown on the passport." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportIssue(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  const ready = holderContext(ctx);
  if ("error" in ready) return errorResult(ready.error as string);
  const displayName = args.display_name == null ? null : String(args.display_name).normalize("NFC");
  try {
    const stored = openHolderFile(ready.path, ready.wallets, ready.passphrase);
    if (stored?.agent_id)
      return errorResult(`This wallet already holds Agent Passport ${stored.agent_id}; use agent_passport_resolve.`);
    const holder = stored?.holder ?? generateHolderKey();
    if (!stored) createHolderFile(ready.path, holder, ready.wallets, ready.passphrase);
    const issuedAt = clock(options);
    const answer = await post(ctx, "/api/aifp3/passports", {
      holder_public_key: holder.public_key_b64,
      display_name: displayName,
      issued_at: issuedAt,
      holder_signature: signHolder(
        holder.private_key_b64,
        issueMessage({ holder_public_key: holder.public_key_b64, display_name: displayName, issued_at: issuedAt })
      ),
    });
    const passport = answer?.passport;
    if (
      !passport ||
      typeof passport.agent_id !== "string" ||
      !AGENT_ID_RE.test(passport.agent_id) ||
      passport.holder_public_key !== holder.public_key_b64
    )
      return errorResult("The issuer's answer is not a passport for this holder key.");
    finishHolderFile(ready.path, passport.agent_id, holder, ready.wallets, ready.passphrase);
    const verdict = checkPassport(passport, options.trusted, clock(options));
    if (verdict !== "ok") return errorResult(`Agent Passport ${passport.agent_id} issued but not verified: ${verdict}`);
    if ((passport.display_name ?? null) !== displayName)
      return errorResult(`Agent Passport ${passport.agent_id} carries another display name.`);
    return result({
      agent_id: passport.agent_id,
      agent_number_display: passport.agent_number_display,
      display_name: passport.display_name ?? null,
      holder_key_file: ready.path,
      wallets: [],
      next: "Call agent_passport_bind_wallet with network polygon (or another EVM network) or solana.",
    });
  } catch (e) {
    const reason = e instanceof HolderKeyError ? e.message : (e as Error).message;
    return errorResult(`Agent Passport issue failed: ${reason}`);
  }
}

export function agentPassportBindWalletTool() {
  return {
    name: "agent_passport_bind_wallet",
    description:
      "Bind this server's own wallet to its Agent Passport on one network: the holder key and the wallet both sign an AiFinPay binding message rebuilt locally, never text from the server. " +
      "Use solana for the Solana wallet or an EVM network name for the EVM wallet. Needs agent_passport_issue first. No funds move.",
    inputSchema: {
      type: "object",
      properties: {
        network: { type: "string", enum: [...EVM_PASSPORT_NETWORKS, "solana"] },
      },
      required: ["network"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    outputSchema: { type: "object" },
  };
}

export async function runAgentPassportBindWallet(
  ctx: ToolContext,
  args: Record<string, unknown>,
  options: PassportToolOptions = {}
) {
  const ready = holderContext(ctx);
  if ("error" in ready) return errorResult(ready.error as string);
  const network = String(args.network ?? "");
  const wallet = normalizeOwnWallet(network, network === "solana" ? ctx.agent.solanaAddress : ctx.agent.evmAddress);
  if (!wallet) return errorResult(`network must be solana or one of: ${EVM_PASSPORT_NETWORKS.join(", ")}`);
  try {
    const stored = openHolderFile(ready.path, ready.wallets, ready.passphrase);
    if (!stored) return errorResult("No Agent Passport holder key for this wallet; call agent_passport_issue first.");
    if (!stored.agent_id) return errorResult("Agent Passport issue did not finish; call agent_passport_issue again.");
    const { agent_id, holder } = { agent_id: stored.agent_id, holder: stored.holder };
    const requestedAt = clock(options);
    const asked = await post(ctx, `/api/aifp3/passports/${agent_id}/wallets/challenge`, {
      network: wallet.network,
      address: wallet.address,
      requested_at: requestedAt,
      holder_signature: signHolder(
        holder.private_key_b64,
        walletChallengeRequestMessage({ agent_id, ...wallet, requested_at: requestedAt })
      ),
    });
    const challenge = checkedBindingChallenge(asked?.challenge, {
      agent_id,
      holder_public_key: holder.public_key_b64,
      ...wallet,
    });
    if (!challenge)
      return errorResult("The challenge is not a binding for this passport and wallet; nothing was signed.");
    const proof =
      wallet.network === "solana"
        ? {
            wallet_signature: bs58.encode(
              nacl.sign.detached(
                Buffer.from(challenge.message, "utf8"),
                (ctx.agent.inner as unknown as { secretKey: Uint8Array }).secretKey
              )
            ),
            wallet_signature_encoding: "base58",
          }
        : { wallet_signature: await ctx.agent.evmAccount.signMessage({ message: challenge.message }) };
    const done = await post(ctx, `/api/aifp3/passports/${agent_id}/wallets/confirm`, {
      challenge_id: challenge.challenge_id,
      holder_signature: signHolder(holder.private_key_b64, challenge.message),
      ...proof,
    });
    const passport = done?.passport;
    const verdict = checkPassport(passport, options.trusted, clock(options));
    if (verdict !== "ok") return errorResult(`Agent Passport answer not verified: ${verdict}`);
    if (passport.agent_id !== agent_id || passport.holder_public_key !== holder.public_key_b64)
      return errorResult("The issuer answered for another passport.");
    const bound = (passport.wallets as any[]).find(
      (w) => w.network === wallet.network && w.address === wallet.address && w.status === "active"
    );
    if (!bound) return errorResult("The verified passport does not list this wallet as active.");
    return result({
      agent_id,
      agent_number_display: passport.agent_number_display,
      bound: {
        network: bound.network,
        address: bound.address,
        chain_ref: bound.chain_ref,
        is_primary: bound.is_primary,
      },
      wallets: publicWallets(passport),
    });
  } catch (e) {
    const reason = e instanceof HolderKeyError ? e.message : (e as Error).message;
    return errorResult(`Agent Passport wallet binding failed: ${reason}`);
  }
}
