/**
 * AiFinPay agent SDK — Unified Agent Economy layer for AI agents.
 *
 * Production-RC note: new value movement must use the canonical v1.3
 * SettlementClient / executeSettlementInvoice flow. Production signing
 * additionally requires an independently trusted deployment pin; a
 * backend-provided address/hash alone is never sufficient authority.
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
  verifyAgentPassportIssuerSignature,
  agentPassportWallet,
} from "./agentPassport.js";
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
} from "./agentPassport.js";

// ── Canonical route-specific v1.3 settlement ─────────────────────────────
export {
  SettlementClient,
  SettlementProtocolError,
  SettlementConfirmationPendingError,
  validateSettlementInvoice,
  validateTrustedSettlementRoutePin,
  verifySettlementRouteOnChain,
  executeSettlementInvoice,
  SETTLEMENT_CHAIN_IDS,
  SETTLEMENT_EXPECTED_BPS,
} from "./settlement.js";
// Thrown by SettlementClient for transport failures (timeout, refused redirect,
// oversized response) — export it so callers can tell those from protocol errors.
export { SettlementHttpError } from "./settlementHttp.js";
export * from "./settlementV14.js";
export type {
  SettlementRouteClass,
  SettlementClientOptions,
  SettlementEvmNetwork,
  SettlementRoute,
  TrustedSettlementRoutePin,
  TrustedSettlementRouteRegistry,
  SettlementInvoiceInput,
  SettlementInvoice,
  NativeSettlementInvoice,
  StableSettlementInvoice,
  SettlementExecution,
} from "./settlement.js";

// ── Unified surface (Phase 1+ / legacy callers remain source-compatible) ──
export {
  SPLITTER_ROUTES,
  SPLITTER_GOVERNANCE,
  SPLITTER_REGISTRY_SOURCE,
  resolveSplitterRoute,
  resolveSettlingSplitterRoute,
  UnknownSplitterRouteError,
  SplitterRouteNotSettlingError,
} from "./splitterRoutes.js";
export type { SplitterRoute, SplitterRouteChain, SplitterRouteKey, SplitterRouteDeployment } from "./splitterRoutes.js";
export { botchain, robinhood, xrplevm } from "./chains.js";
export { arc, arcTestnet } from "./chains.js";

// ── Environment & protocol-version resolver (AIFINP-223) ─────────────────
export {
  resolveDeployment,
  isV14Available,
  DeploymentResolverError,
  UnsupportedDevNetworkError,
  VersionUnavailableError,
  DeploymentDisabledError,
  NoDeploymentError,
} from "./deploymentResolver.js";
export type {
  SdkEnvironment,
  ProtocolVersion,
  RequestedVersion,
  ResolveDeploymentOptions,
  ResolvedDeployment,
} from "./deploymentResolver.js";
export { V14_DEPLOYMENTS, V14_DEPLOYMENTS_SOURCE, V14_DEV_NETWORKS } from "./generated/v14Deployments.generated.js";
export type { V14Deployment, V14Asset, V14Splitter, V14Safe } from "./generated/v14Deployments.generated.js";

// ── Solana environment & protocol-version resolver (AIFINP-224) ──────────
export {
  resolveSolanaDeployment,
  isSolanaV14Available,
  UnsupportedSolanaDevNetworkError,
  SolanaVersionUnavailableError,
  SolanaV12UnavailableError,
  SolanaDeploymentDisabledError,
  NoSolanaDeploymentError,
} from "./solanaDeploymentResolver.js";
export type {
  SolanaProtocolVersion,
  SolanaRequestedVersion,
  ResolveSolanaDeploymentOptions,
  ResolvedSolanaDeployment,
} from "./solanaDeploymentResolver.js";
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
} from "./accountDeploymentResolver.js";
export type {
  AccountChainFamily,
  AccountRequestedVersion,
  ResolveAccountDeploymentOptions,
} from "./accountDeploymentResolver.js";
export {
  AccountV14Error,
  accountV14Rpc,
  accountV14SignerFromSeed,
  authorizedAccountV14Pin,
  validateAccountV14Quote,
  prepareAccountV14Settlement,
  executeAccountV14Settlement,
  assertPreparedAccountV14Recovery,
  readAccountV14Revert,
} from "./settlementAccountV14.js";
export type {
  AccountV14Family,
  AccountV14Network,
  AccountV14Pin,
  AccountV14Plan,
  AccountV14Prepared,
  AccountV14Rpc,
  AccountV14Signer,
  AccountV14SettlementCall,
  AptosV14SettlementCall,
  NearV14SettlementCall,
} from "./settlementAccountV14.js";
export { APTOS_V14_DEPLOYMENTS, APTOS_V14_DEPLOYMENTS_SOURCE } from "./generated/aptosV14Deployments.generated.js";
export type { AptosV14Deployment, AptosNetwork } from "./generated/aptosV14Deployments.generated.js";
export { NEAR_V14_DEPLOYMENTS, NEAR_V14_DEPLOYMENTS_SOURCE } from "./generated/nearV14Deployments.generated.js";
export type { NearV14Deployment, NearNetwork } from "./generated/nearV14Deployments.generated.js";
export { TRON_V14_DEPLOYMENTS, TRON_V14_DEPLOYMENTS_SOURCE } from "./generated/tronV14Deployments.generated.js";
export type { TronV14Deployment } from "./generated/tronV14Deployments.generated.js";

export { AiFinPayAgent, SPLITTER_DEPLOYMENTS, paymentIdFor } from "./unifiedAgent.js";
export type {
  AiFinPayAgentOptions,
  CallOptions,
  ChainId,
  SplitterChainName,
  SplitterDeployment,
  AnyEvmChainName,
  ProviderEntry,
  BalanceSnapshot,
  ReputationSnapshot,
  BudgetCaps,
  SessionHandle,
  SessionReceipt,
  NetworkAgent,
} from "./unifiedAgent.js";
export {
  ProviderUnknownError,
  WrongChainBalanceError,
  InsufficientFundsError,
  BudgetCapExceededError,
  SettlementError,
  SessionExpiredError,
} from "./unifiedAgent.js";

// ── AIFP-1 merchant paywall (gateway.aifinpay.io) ────────────────────────
export {
  aifp1Fetch,
  Aifp1ReceiptCache,
  MemoryMerchantPinStore,
  FileMerchantPinStore,
  scopeCovers,
  prefixHint,
  parseGatewayUrl,
  idempotencyKeyFor,
  paymentAuthorizationMessage,
  recoverAifp1Payment,
  describeQuote,
} from "./aifp1.js";
export type {
  Aifp1PaymentRecovery,
  Aifp1PaymentSigner,
  Aifp1Scope,
  Aifp1Challenge,
  Aifp1Quote,
  Aifp1PayResult,
  CryptoPaymentMetadata,
  Aifp1CachedReceipt,
  Aifp1MerchantPinStore,
  Aifp1FetchOptions,
  Aifp1FlowEvent,
  Aifp1V14Chain,
  Aifp1Deps,
  QuoteSummary,
} from "./aifp1.js";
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
} from "./aifp1.js";

// ── Cross-chain orchestration ─────────────────────────────────────────────
export {
  bridgeQuote,
  bridgeExecute,
  bridgeWaitForArrival,
  EVM_CHAINS,
  USDC_NATIVE,
  USDC_BRIDGED,
} from "./crossChain.js";
export type { BridgeQuote, BridgeReceipt, BridgeQuoteOptions, EvmChainName } from "./crossChain.js";

export { SDK_VERSION, SDK_USER_AGENT } from "./version.js";

// ── Legacy chain-aware public API (back-compat only) ─────────────────────
export { Agent, AGENT_FRAMEWORKS } from "./agent.js";
export type { AgentFramework, AgentOptions, Invoice, PayInit } from "./agent.js";
export {
  AiFinPayError,
  FacilitatorNotImplementedError,
  FundingTimeoutError,
  PaymentTooExpensiveError,
  SeatNotFoundError,
  UnsupportedFacilitatorError,
  X402Error,
  toSafeError,
} from "./errors.js";
export type { SafeErrorShape } from "./errors.js";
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
} from "./spendLedger.js";

export * from "./wallet.js";
export { evmPrivateKeyWallet, eip1193Wallet, viemWalletClientWallet } from "./agentWallet.js";
export type { AgentWallet, Eip1193Provider, EvmWalletClient } from "./agentWallet.js";
export { getAgentHistory, getQuota, AGENT_RECEIPT_FIELDS, AGENT_TRANSACTION_FIELDS } from "./agentHistory.js";
export type { AgentHistoryOptions, QuotaOptions, QuotaBatch, QuotaSummary } from "./agentHistory.js";
// Verified native v1.4 execution and read-only quote inspection.
export {
  executeV14Settlement,
  validateV14SettlementCall,
  checkV14Submittable,
  V14SettlementError,
  routeIdOf,
  assertPreparedV14Recovery,
} from "./settlementV14.js";
export type { V14ExecutionContext, V14SettlementCall, V14Quote, V14ValidateOptions } from "./settlementV14.js";

// Independent chain/native/gas/token descriptors, without activation authority.
export { PAYMENT_CHAINS, nativePayable, paymentChain, paymentStableAsset } from "./paymentChains.js";
export type { PaymentChain } from "./paymentChains.js";

// Solana v1.4 codecs/preflight are inventory-aware; public payment availability
// stays subject to the canonical registry gate.
export * from "./settlementSolanaV14.js";
export type {
  Aifp1EvmPaymentRecovery,
  Aifp1SolanaPaymentRecovery,
  Aifp1AccountPaymentRecovery,
  Aifp1SettlementChain,
  Aifp1RecoveryOptions,
} from "./aifp1.js";
export { solanaQuoteAuthorizationMessage } from "./aifp1.js";
