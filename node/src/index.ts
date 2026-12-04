/**
 * AiFinPay agent SDK — Unified Agent Economy layer for AI agents.
 *
 * Value movement uses the v1.4 settlement executors (EVM, Solana, Aptos,
 * NEAR). Production signing requires an owner-authorized deployment from the
 * registry; a backend-provided address/hash alone is never sufficient
 * authority.
 */

// ── AIFP-3 global Agent Passport ─────────────────────────────────────────
export {
  AgentPassportError,
  normalizeAgentPassportIdentifier,
  resolveAgentPassport,
  generateAgentPassportHolderKeypair,
  signAgentPassportHolderMessage,
  issueAgentPassport,
  createAgentPassport,
  requestAgentPassportWalletBinding,
  confirmAgentPassportWalletBinding,
  bindAgentPassportWallet,
  revokeAgentPassportWallet,
  rotateAgentPassportHolder,
  verifyAgentPassportIssuerSignature,
  checkAgentPassport,
  normalizeAgentPassportWallet,
  agentPassportIssuerKeyId,
  agentPassportHolderFingerprint,
  agentPassportIssueMessage,
  agentPassportWalletChallengeRequestMessage,
  agentPassportWalletBindingMessage,
  agentPassportActionRequestMessage,
  agentPassportActionMessage,
  AGENT_PASSPORT_SCHEMA,
  AGENT_PASSPORT_ISSUER_KEYS,
  agentPassportWallet,
} from "./agent/passport.js";
export type {
  AgentPassportNetwork,
  AgentPassportChainFamily,
  AgentPassportStatus,
  AgentPassportWalletStatus,
  AgentPassportWalletBinding,
  AgentPassportIssuerProof,
  AgentPassportIdentity,
  AgentPassportHolderKeypair,
  AgentPassportWalletChallenge,
  AgentPassportIssuerKey,
  AgentPassportVerifyOptions,
  AgentPassportRequestOptions,
  AgentPassportWalletProof,
  AgentPassportVerdict,
  AgentPassportActionPayload,
} from "./agent/passport.js";

// ── Settlement errors and transport ──────────────────────────────────────
export { SettlementProtocolError, SettlementConfirmationPendingError } from "./settlement/errors.js";
// Thrown for transport failures (timeout, refused redirect, oversized
// response) — export it so callers can tell those from protocol errors.
export { SettlementHttpError } from "./lib/settlementHttp.js";
export * from "./settlement/evm.js";
export { botchain, robinhood, xrplevm } from "./config/chains.js";
export { arc, arcTestnet } from "./config/chains.js";

// ── Environment & protocol-version resolver (AIFINP-223) ─────────────────
export {
  resolveDeployment,
  isV14Available,
  DeploymentResolverError,
  UnsupportedDevNetworkError,
  VersionUnavailableError,
  DeploymentDisabledError,
  NoDeploymentError,
} from "./deployments/evm.js";
export type {
  SdkEnvironment,
  ProtocolVersion,
  RequestedVersion,
  ResolveDeploymentOptions,
  ResolvedDeployment,
} from "./deployments/evm.js";
export { V14_DEPLOYMENTS, V14_DEPLOYMENTS_SOURCE, V14_DEV_NETWORKS } from "./generated/v14Deployments.generated.js";
export type { V14Deployment, V14Asset, V14Splitter, V14Safe } from "./generated/v14Deployments.generated.js";

// ── Solana environment & protocol-version resolver (AIFINP-224) ──────────
export {
  resolveSolanaDeployment,
  isSolanaV14Available,
  UnsupportedSolanaDevNetworkError,
  SolanaVersionUnavailableError,
  SolanaDeploymentDisabledError,
  NoSolanaDeploymentError,
} from "./deployments/solana.js";
export type {
  SolanaProtocolVersion,
  SolanaRequestedVersion,
  ResolveSolanaDeploymentOptions,
  ResolvedSolanaDeployment,
} from "./deployments/solana.js";
export {
  SOLANA_V14_DEPLOYMENTS,
  SOLANA_V14_DEPLOYMENTS_SOURCE,
  SOLANA_DEV_NETWORKS,
} from "./generated/solanaV14Deployments.generated.js";
export type { SolanaV14Deployment, SolanaNetwork } from "./generated/solanaV14Deployments.generated.js";

// Aptos/NEAR: fetchPaid pays natively through opts.accountV14; Node only.
export {
  getAptosDeployment,
  getNearDeployment,
  resolveAptosDeployment,
  resolveNearDeployment,
  AccountDeploymentResolverError,
} from "./deployments/account.js";
export type {
  AccountChainFamily,
  AccountRequestedVersion,
  ResolveAccountDeploymentOptions,
} from "./deployments/account.js";
export { AccountV14Error } from "./settlement/account/types.js";
export { accountV14Rpc } from "./settlement/account/rpc.js";
export {
  accountV14SignerFromSeed,
  prepareAccountV14Settlement,
  executeAccountV14Settlement,
  assertPreparedAccountV14Recovery,
  readAccountV14Revert,
} from "./settlement/account/execute.js";
export { authorizedAccountV14Pin, validateAccountV14Quote } from "./settlement/account/quote.js";
export type {
  AccountV14Family,
  AccountV14Network,
  AccountV14Pin,
  AccountV14Prepared,
  AccountV14Signer,
  AccountV14SettlementCall,
  AptosV14SettlementCall,
  NearV14SettlementCall,
} from "./settlement/account/types.js";
export type { AccountV14Plan } from "./settlement/account/execute.js";
export type { AccountV14Rpc } from "./settlement/account/rpc.js";
export { APTOS_V14_DEPLOYMENTS, APTOS_V14_DEPLOYMENTS_SOURCE } from "./generated/aptosV14Deployments.generated.js";
export type { AptosV14Deployment, AptosNetwork } from "./generated/aptosV14Deployments.generated.js";
export { NEAR_V14_DEPLOYMENTS, NEAR_V14_DEPLOYMENTS_SOURCE } from "./generated/nearV14Deployments.generated.js";
export type { NearV14Deployment, NearNetwork } from "./generated/nearV14Deployments.generated.js";
export { TRON_V14_DEPLOYMENTS, TRON_V14_DEPLOYMENTS_SOURCE } from "./generated/tronV14Deployments.generated.js";
export type { TronV14Deployment } from "./generated/tronV14Deployments.generated.js";

export { AiFinPayAgent } from "./agent/AiFinPayAgent.js";
export type {
  AiFinPayAgentOptions,
  CallOptions,
  ChainId,
  ProviderEntry,
  BalanceSnapshot,
  BudgetCaps,
  NetworkAgent,
} from "./agent/types.js";
export type { AnyEvmChainName } from "./agent/evmChains.js";
export {
  ProviderUnknownError,
  WrongChainBalanceError,
  InsufficientFundsError,
  BudgetCapExceededError,
  SettlementError,
  SessionExpiredError,
} from "./agent/errors.js";

// ── AIFP-1 merchant paywall (gateway.aifinpay.io) ────────────────────────
export { aifp1Fetch } from "./aifp1/fetch.js";
export { Aifp1ReceiptCache } from "./aifp1/receiptCache.js";
export { MemoryMerchantPinStore, FileMerchantPinStore } from "./aifp1/merchantPins.js";
export { scopeCovers, prefixHint, parseGatewayUrl } from "./aifp1/scope.js";
export { idempotencyKeyFor, paymentAuthorizationMessage } from "./aifp1/pay.js";
export { recoverAifp1Payment } from "./aifp1/recovery.js";
export { describeQuote } from "./aifp1/types.js";
export type { Aifp1PaymentRecovery, Aifp1PaymentSigner } from "./aifp1/recovery.js";
export type {
  Aifp1Scope,
  Aifp1Challenge,
  Aifp1Quote,
  Aifp1PayResult,
  CryptoPaymentMetadata,
  QuoteSummary,
} from "./aifp1/types.js";
export type { Aifp1CachedReceipt } from "./aifp1/receiptCache.js";
export type { Aifp1MerchantPinStore } from "./aifp1/merchantPins.js";
export type { Aifp1FetchOptions, Aifp1FlowEvent, Aifp1V14Chain, Aifp1Deps } from "./aifp1/options.js";
export {
  Aifp1Error,
  Aifp1QuoteError,
  Aifp1PayError,
  Aifp1FinalizedFailureError,
  Aifp1SettlementUnsupportedError,
  Aifp1ReceiptRejectedError,
  Aifp1MerchantChangedError,
  Aifp1GatewayRetiredError,
  Aifp1ActiveReceiptError,
} from "./aifp1/errors.js";

// ── Cross-chain orchestration ─────────────────────────────────────────────
export { bridgeQuote, bridgeExecute, bridgeWaitForArrival, EVM_CHAINS, USDC_NATIVE } from "./bridge/crossChain.js";
export type {
  BridgeQuote,
  BridgeReceipt,
  BridgeArrival,
  BridgeQuoteOptions,
  EvmChainName,
} from "./bridge/crossChain.js";

export { SDK_VERSION, SDK_USER_AGENT } from "./config/version.js";

// ── Legacy chain-aware public API (back-compat only) ─────────────────────
export { Agent, AGENT_FRAMEWORKS } from "./agent/base.js";
export type { AgentFramework, AgentOptions, PayInit } from "./agent/base.js";
export {
  AiFinPayError,
  FacilitatorNotImplementedError,
  FundingTimeoutError,
  PaymentTooExpensiveError,
  SeatNotFoundError,
  UnsupportedFacilitatorError,
  X402Error,
  toSafeError,
} from "./lib/errors.js";
export type { SafeErrorShape } from "./lib/errors.js";
/** @deprecated Legacy x402 facilitators — use AIFP-1/AIFP-2 settlement instead */
export { AiFinPayFacilitator, CoinbaseX402Facilitator, REGISTERED, detectFacilitator } from "./facilitators/index.js";
/** @deprecated Legacy x402 facilitators — use AIFP-1/AIFP-2 settlement instead */
export type {
  AuthPayload,
  AuthRequestContext,
  Facilitator,
  FacilitatorClass,
  PayOptions,
} from "./facilitators/index.js";

export {
  type SpendLedger,
  type SpendLedgerBinding,
  type QuoteAdmission,
  MemorySpendLedger,
  FileSpendLedger,
} from "./agent/spendLedger.js";

export * from "./wallet.js";
export { evmPrivateKeyWallet, eip1193Wallet, viemWalletClientWallet } from "./agent/wallet.js";
export type { AgentWallet, Eip1193Provider, EvmWalletClient } from "./agent/wallet.js";
export { getAgentHistory, getQuota, AGENT_RECEIPT_FIELDS, AGENT_TRANSACTION_FIELDS } from "./agent/history.js";
export type { AgentHistoryOptions, QuotaOptions, QuotaBatch, QuotaSummary } from "./agent/history.js";
// Verified native v1.4 execution and read-only quote inspection.
export {
  executeV14Settlement,
  validateV14SettlementCall,
  checkV14Submittable,
  V14SettlementError,
  routeIdOf,
  assertPreparedV14Recovery,
} from "./settlement/evm.js";
export type { V14ExecutionContext, V14SettlementCall, V14Quote, V14ValidateOptions } from "./settlement/evm.js";

// Independent chain/native/gas/token descriptors, without activation authority.
export { PAYMENT_CHAINS, nativePayable, paymentChain, paymentStableAsset } from "./config/paymentChains.js";
export type { PaymentChain } from "./config/paymentChains.js";

// Solana v1.4 codecs/preflight are inventory-aware; public payment availability
// stays subject to the canonical registry gate.
export * from "./settlement/solana.js";
export type {
  Aifp1EvmPaymentRecovery,
  Aifp1SolanaPaymentRecovery,
  Aifp1AccountPaymentRecovery,
  Aifp1SettlementChain,
  Aifp1RecoveryOptions,
} from "./aifp1/recovery.js";
export { solanaQuoteAuthorizationMessage } from "./aifp1/quote.js";
