import type { Chain } from "viem";
import { arbitrum, avalanche, base, bsc, optimism, polygon, unichain } from "viem/chains";
import { V14_DEPLOYMENTS } from "../generated/v14Deployments.generated.js";
import { arc, arcTestnet, botchain, robinhood, xrplevm } from "./chains.js";

/** Default RPC: the chain object's first public endpoint. Callers may override. */
function chainRpc(chain: Chain): string {
  const rpc = chain.rpcUrls.default.http[0];
  if (!rpc) throw new Error(`no default RPC for ${chain.name}`);
  return rpc;
}

export interface PaymentChainDescriptor {
  chainId: number;
  label: string;
  /** Gas currency, and the native pay asset unless stablecoinOnly. */
  native: string;
  gasModel: "evm" | "op" | "nitro";
  defaultRpc: string;
  coingeckoId: string;
  maxSaneUsd: number;
  /** The gas token is itself a pinned stablecoin (Arc: native USDC is an
   *  18-decimal view of the 6-decimal ERC-20). Payment goes only through the
   *  pinned token; there is no native quote, and the native symbol names it. */
  stablecoinOnly?: true;
  /** Gas token has no USD price (BOT Chain): pay only in a pinned stablecoin. */
  noNativePayment?: true;
  /** Test network: quotes are network_mode "test", never live money. */
  testnet?: true;
}

// chainId stays a literal: settlementV14 compares each registry record's
// chainId against it, so it must not be read from the registry it checks.
const DESCRIPTORS = {
  polygon: {
    chainId: 137,
    label: "Polygon",
    native: "POL",
    gasModel: "evm",
    defaultRpc: chainRpc(polygon),
    coingeckoId: "polygon-ecosystem-token",
    maxSaneUsd: 1000,
  },
  base: {
    chainId: 8453,
    label: "Base",
    native: "ETH",
    gasModel: "op",
    defaultRpc: chainRpc(base),
    coingeckoId: "ethereum",
    maxSaneUsd: 100000,
  },
  optimism: {
    chainId: 10,
    label: "Optimism",
    native: "ETH",
    gasModel: "op",
    defaultRpc: chainRpc(optimism),
    coingeckoId: "ethereum",
    maxSaneUsd: 100000,
  },
  arbitrum: {
    chainId: 42161,
    label: "Arbitrum",
    native: "ETH",
    gasModel: "nitro",
    defaultRpc: chainRpc(arbitrum),
    coingeckoId: "ethereum",
    maxSaneUsd: 100000,
  },
  avalanche: {
    chainId: 43114,
    label: "Avalanche",
    native: "AVAX",
    gasModel: "evm",
    defaultRpc: chainRpc(avalanche),
    coingeckoId: "avalanche-2",
    maxSaneUsd: 100000,
  },
  bnb: {
    chainId: 56,
    label: "BNB Chain",
    native: "BNB",
    gasModel: "evm",
    defaultRpc: chainRpc(bsc),
    coingeckoId: "binancecoin",
    maxSaneUsd: 100000,
  },
  unichain: {
    chainId: 130,
    label: "Unichain",
    native: "ETH",
    gasModel: "op",
    defaultRpc: chainRpc(unichain),
    coingeckoId: "ethereum",
    maxSaneUsd: 100000,
  },
  xrplevm: {
    chainId: 1440000,
    label: "XRPL EVM",
    native: "XRP",
    gasModel: "evm",
    defaultRpc: chainRpc(xrplevm),
    coingeckoId: "ripple",
    maxSaneUsd: 1000,
  },
  robinhood: {
    chainId: 4663,
    label: "Robinhood",
    native: "ETH",
    gasModel: "nitro",
    defaultRpc: chainRpc(robinhood),
    coingeckoId: "ethereum",
    maxSaneUsd: 100000,
  },
  botchain: {
    chainId: 677,
    label: "BOT Chain",
    native: "BOT",
    gasModel: "evm",
    defaultRpc: chainRpc(botchain),
    coingeckoId: "",
    maxSaneUsd: 1000,
    noNativePayment: true,
  },
  // Gas is native USDC at $1 per 10^18 units, so a gas cap in native units is
  // already a USD amount. No price feed is read: there is no native payment.
  arc: {
    chainId: 5042,
    label: "Arc",
    native: "USDC",
    gasModel: "evm",
    defaultRpc: chainRpc(arc),
    coingeckoId: "usd-coin",
    maxSaneUsd: 2,
    stablecoinOnly: true,
  },
  arctestnet: {
    chainId: 5042002,
    label: "Arc Testnet",
    native: "USDC",
    gasModel: "evm",
    defaultRpc: chainRpc(arcTestnet),
    coingeckoId: "usd-coin",
    maxSaneUsd: 2,
    stablecoinOnly: true,
    testnet: true,
  },
} as const satisfies Record<string, PaymentChainDescriptor>;

export type PaymentChain = keyof typeof DESCRIPTORS;

/** Owner-selectable EVM execution environments. Listing is not production activation. */
export const PAYMENT_CHAINS: Readonly<Record<PaymentChain, Readonly<PaymentChainDescriptor>>> =
  Object.freeze(DESCRIPTORS);

for (const descriptor of Object.values(PAYMENT_CHAINS)) Object.freeze(descriptor);

/** Unknown names never fall through to a default network. */
export function paymentChain(name: string): (typeof PAYMENT_CHAINS)[PaymentChain] | undefined {
  return Object.hasOwn(PAYMENT_CHAINS, name) ? PAYMENT_CHAINS[name as PaymentChain] : undefined;
}

// Decimal pins per network and registry asset symbol. The registry supplies
// the token address; decimals are pinned here because the registry has none.
// A symbol missing here has no decimals, so it cannot be paid with.
// BNB and Robinhood USDe are 18 decimals. XRPL EVM has no pinned stablecoin.
const TOKEN_DECIMALS: Readonly<Record<string, Readonly<Record<string, 6 | 18>>>> = {
  polygon: { USDC: 6, "USDC.e": 6 },
  base: { USDC: 6 },
  optimism: { USDC: 6 },
  arbitrum: { USDC: 6 },
  avalanche: { USDC: 6, USDT: 6 },
  bnb: { USDC: 18, USDT: 18 },
  unichain: { USDC: 6 },
  robinhood: { USDe: 18, USDG: 6 },
  amoy: { USDC: 6 },
  botchain: { USDT: 6 },
  // EURC is deliberately not pinned.
  arc: { USDC: 6 },
  arctestnet: { USDC: 6 },
};

/** Whether msg.value may pay: false on stablecoinOnly and noNativePayment chains. */
export function nativePayable(descriptor: PaymentChainDescriptor): boolean {
  return descriptor.stablecoinOnly !== true && descriptor.noNativePayment !== true;
}

/** Decimals of a registry token on a network: its registry symbol, then the pin. */
export function pinnedTokenDecimals(chain: string, token: string): 6 | 18 | undefined {
  if (!Object.hasOwn(TOKEN_DECIMALS, chain)) return undefined;
  const asset = V14_DEPLOYMENTS[chain]?.splitter.assets.find((a) => a.address.toLowerCase() === token.toLowerCase());
  return asset && Object.hasOwn(TOKEN_DECIMALS[chain], asset.symbol) ? TOKEN_DECIMALS[chain][asset.symbol] : undefined;
}

/** Descriptor exists only when BOTH the deployed address and its decimals are pinned. */
export function paymentStableAsset(
  chain: PaymentChain,
  asset: string
): { symbol: string; address: `0x${string}`; decimals: 6 | 18 } | undefined {
  const pin = V14_DEPLOYMENTS[chain]?.splitter.assets.find((a) => a.symbol === asset);
  const decimals = pin && pinnedTokenDecimals(chain, pin.address);
  return pin && decimals ? { ...pin, decimals } : undefined;
}
