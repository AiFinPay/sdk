/** viem chain objects for every EVM network the agent can reach. */
import { viemWalletClientWallet } from "./wallet.js";
import { polygon, base, arbitrum, optimism, bsc, unichain, avalanche, type Chain } from "viem/chains";
import { type PaymentChain } from "../config/paymentChains.js";
import { botchain, xrplevm, robinhood, arc, arcTestnet } from "../config/chains.js";
import { AiFinPayError } from "../lib/errors.js";
import { type EvmChainName } from "../bridge/crossChain.js";
import { AiFinPayAgentOptions } from "./types.js";

export function withEvmWalletClient(opts: AiFinPayAgentOptions): AiFinPayAgentOptions {
  if (!opts.evmWalletClient) return opts;
  if (opts.evmWallet || opts.evmPrivateKey) {
    throw new AiFinPayError("Set only one of evmWalletClient, evmWallet or evmPrivateKey.");
  }
  const account = opts.evmWalletClient.account;
  if (!account || account.type !== "local" || typeof account.signTransaction !== "function") {
    throw new AiFinPayError(
      "evmWalletClient must contain a local account that can sign raw transactions; JSON-RPC send-only accounts are unsupported."
    );
  }
  return { ...opts, evmWallet: viemWalletClientWallet(opts.evmWalletClient) };
}

// ── EVM chain object lookup — viem chains keyed by our EvmChainName ─────

const EVM_CHAIN_OBJECTS: Record<EvmChainName | PaymentChain, Chain> = {
  polygon,
  bsc,
  bnb: bsc,
  arbitrum,
  optimism,
  base,
  avalanche,
  unichain,
  robinhood,
  botchain,
  xrplevm,
  arc,
  arctestnet: arcTestnet,
};

/**
 * Every EVM chain name the SDK knows an RPC/client for: LiFi bridge chains
 * (EvmChainName) + v1.4 payment chains. Used for evmRpcUrls overrides and the
 * internal client cache.
 */
export type AnyEvmChainName = EvmChainName | PaymentChain;

export function evmChainObject(name: AnyEvmChainName): Chain | undefined {
  return Object.hasOwn(EVM_CHAIN_OBJECTS, name) ? EVM_CHAIN_OBJECTS[name] : undefined;
}
