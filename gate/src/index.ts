// ──────────────────────────────────────────────────────────────────────────
// @aifinpay/gate — put your own API behind AIFP-1, in your own process.
//
//   const merchant = new AifpMerchant();                       // env: AIFP_MERCHANT_ID / _SECRET
//   await merchant.ensureResources([{ route_pattern: "/api/search", type: "api", tier: "complex" }]);
//   const registry = new ResourceRegistry({ merchant }); registry.start();
//   app.use(aifpGate({ merchantId: merchant.merchantId, registry, receiptJournal: postgresReceiptJournal(pool) }));
//
// Line 2 also makes the endpoint appear in the AiFinPay dashboard — the SDK
// and the panel write the same registry, so there is nothing to sync.
//
// This package moves no money and holds no keys. It verifies a signed receipt
// locally and counts prepaid billing units down; settlement happens on-chain
// between the agent and the merchant's own wallet.
// ──────────────────────────────────────────────────────────────────────────

export { createGate, refundUnits } from "./core.js";
export type { GateOptions } from "./core.js";
export {
  DETAIL_QUOTA_EXHAUSTED,
  DETAIL_RECEIPT_EXPIRED,
  DETAIL_VERIFY_FAILED,
  HEADER_QUOTA_REMAINING,
  HEADER_MODE,
  HEADER_SHADOW_STATUS,
  CDN_CACHE_HEADERS,
  NO_STORE,
} from "./core.js";

export { aifpGate } from "./express.js";
export { aifpDiscovery, buildDiscoveryDocument } from "./discovery.js";
export type { DiscoveryOptions, DiscoveryResource } from "./discovery.js";
export { discoveryLinkHeader, isHtmlContentType, LLMS_TXT_PATH, X402_DISCOVERY_PATH } from "./discovery-link.js";
export type { DiscoveryLinkOptions, DiscoveryLinkSetting } from "./discovery-link.js";

export { MemoryStore } from "./stores/memory.js";
export { redisStore, primeRedisStore, REDIS_INCRBY_SCRIPT } from "./stores/redis.js";
export type { GateStore } from "./stores/types.js";
export type { MemoryStoreOptions } from "./stores/memory.js";
export type { RedisLike, RedisStoreOptions } from "./stores/redis.js";

export { AifpMerchant } from "./management.js";
export type { AifpMerchantOptions } from "./management.js";
export { ResourceRegistry } from "./registry.js";
export type { ResourceRegistryOptions } from "./registry.js";

export {
  knownAiAgent,
  classifyAgent,
  AI_AGENT_UA_MARKERS,
  AI_AGENT_UA_TABLE,
  GATE_OPERATORS,
  UA_CLASSES,
} from "./agents.js";
export type { AgentIdentity, AiAgentUaEntry, GateOperator, UaClass } from "./agents.js";
export {
  createReaderProof,
  verifySearchBot,
  unprovenPays,
  READER_COOKIE,
  READER_TTL_SECONDS,
  SEARCH_BOT_TABLE,
  SEARCH_BOT_CACHE_MAX,
} from "./unproven.js";
export type {
  DnsResolver,
  FreeBotCategory,
  ReaderProof,
  ReaderProofOptions,
  SearchBotEntry,
  UnprovenPaysOptions,
  VerifySearchBotInput,
} from "./unproven.js";
export { hostedDetect, DETECT_HEADERS, DETECT_TIMEOUT_MS, DETECT_CACHE_MAX } from "./hosted-detect.js";
export type { HostedDetectOptions } from "./hosted-detect.js";
export { decideOperator, normalizeOperatorPolicy, OPERATOR_ACTIONS, OPERATOR_DEFAULT } from "./operator-policy.js";
export type { OperatorDecision } from "./operator-policy.js";
export { scopeCovers } from "./scope.js";
export { matchResource } from "./match.js";
export { inspectPath, spelledAsPath } from "./path.js";
export type { InspectedPath } from "./path.js";
export { buildChallenge } from "./challenge.js";
export {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  paymentRequiredHeader,
  x402Requirements,
  type StandardX402Asset,
  type StandardX402Options,
  type X402Requirements,
} from "./standard-x402.js";
export { ABOUT_DESCRIPTION_MAX, ABOUT_TITLE_MAX, pageAbout, plainText } from "./about.js";
export type { PageAbout } from "./about.js";
export { HEADER_LICENSE, licenseHeaders, receiptLicense } from "./license.js";
export type { ReceiptLicense } from "./license.js";
export { createVerifier } from "./verify.js";
export type { VerifyResult, VerifierOptions } from "./verify.js";

export {
  TIER_WEIGHTS,
  UNIT_PRICE_USD,
  BASE_UNIT_PRICE_USD,
  MIN_BATCH_UNITS,
  weightForTier,
  minRequestsForTier,
  unitPriceUsd,
} from "./pricing.js";

export {
  AifpGateError,
  AifpAuthError,
  AifpConflictError,
  AifpValidationError,
  AifpMeterError,
  StoreCapacityError,
  GateStoreError,
} from "./errors.js";

export type {
  AifpContext,
  AifpReceiptClaims,
  CryptoPaymentMetadata,
  AifpResource,
  GateErrorBody,
  GateEvent,
  GateEventKind,
  GateMode,
  GateRequest,
  GateResult,
  OperatorAction,
  OperatorPolicy,
  OperatorRule,
  ShadowOutcome,
  MerchantPublicView,
  MerchantStats,
  ResourceInput,
  ResourceType,
  Scope,
  SettlementRecord,
  Tier,
} from "./types.js";

export { createGateReporter } from "./reporter.js";
export { GATE_VERSION } from "./identity.js";
export type { TrafficStats } from "./traffic.js";
export type { GateReporter, GateReporterOptions, GateReporterStats, GateReporterError } from "./reporter.js";
export { createGateReporterV2, validReportedEvent, validReportingContext } from "./reporter.js";
export type {
  GateReporterV2,
  GateReporterV2Options,
  GateReporterV2Stats,
  Ack,
  HealthAck,
  Batch,
  BrowserEvent,
  BrowserObservation,
  Channel,
  Consent,
  ErrorResponse,
  FlowRequest,
  FlowResponse,
  HealthError,
  HealthSample,
  Mode,
  ReportedEvent,
  ReportingContext,
  ReportingReason,
  ResponseOutcome,
  ServerObservation,
  UUID,
  UTC,
} from "./reporter.js";

export type {
  ReceiptJournal,
  ReceiptAdmission,
  ReceiptAdmissionResult,
  ReceiptRefund,
} from "./stores/receipt-journal.js";
export { postgresReceiptJournal, POSTGRES_RECEIPT_JOURNAL_MIGRATION } from "./stores/postgres-journal.js";
export type { JournalPostgresQuery } from "./stores/postgres-journal.js";
