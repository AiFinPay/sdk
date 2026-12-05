import { AiFinPayAgent, PAYMENT_CHAINS, type AgentFramework } from "@aifinpay/agent";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { payOptions, type McpConfig } from "./config.js";
import { loadWalletIdentity } from "./identity.js";
import { agentHistoryTool, runAgentHistory } from "./tools/agent-history.js";
import { devPaymentQuoteTool, runDevPaymentQuote } from "./tools/dev-payment-quote.js";
import { agentAddressTool, runAgentAddress } from "./tools/agent-address.js";
import { agentClaimSelfTool, runAgentClaimSelf } from "./tools/agent-claim-self.js";
import { agentQuotaTool, runAgentQuota } from "./tools/agent-quota.js";
import { makeSafeFetch } from "./safe-fetch.js";
import { loadConfigFromEnv, validatePaymentConfig } from "./config.js";
import { PaymentStateStore } from "./payment-state.js";
import { payableFetchTool, runPayableFetch } from "./tools/payable-fetch.js";
import { initCommand, paymentSetupStatusTool, runPaymentSetupStatus } from "./tools/payment-setup-status.js";
import {
  agentPassportResolveTool,
  runAgentPassportResolve,
  settlementRoutesTool,
  runSettlementRoutes,
  settlementInvoiceTool,
  runSettlementInvoice,
  settlementSolanaTool,
  runSettlementSolana,
  settlementCasperTool,
  runSettlementCasper,
} from "./tools/production-control.js";
import { deploymentInfoTool, runDeploymentInfo } from "./tools/supported-chains.js";
import {
  agentPassportBindWalletTool,
  agentPassportIssueTool,
  agentPassportRevokeWalletTool,
  agentPassportRotateKeyTool,
  agentPassportStatusTool,
  agentPassportTokenTool,
  agentPassportUpdateTool,
  runAgentPassportBindWallet,
  runAgentPassportIssue,
  runAgentPassportRevokeWallet,
  runAgentPassportRotateKey,
  runAgentPassportStatus,
  runAgentPassportToken,
  runAgentPassportUpdate,
} from "./tools/agent-passport.js";
import { payChain } from "./pay-chains.js";
import { clientFrameworkLine, frameworkForClient } from "./client-framework.js";
import { errorClass, MCP_TOKEN, MCP_USER_AGENT, MCP_VERSION, track } from "./telemetry.js";

// Every backend/public request made by this server goes through safeFetch.
// Public deployments never lift private-network protection; local development
// may explicitly use AIFINPAY_ALLOW_PRIVATE_FETCH=1.
const safeFetch = makeSafeFetch({
  allowPrivate: process.env.AIFINPAY_ALLOW_PRIVATE_FETCH === "1",
  // Exact hosts an operator vouches for. Skips only the DNS pre-check, and only
  // for those names — see safe-fetch.ts for why this is not a proxy switch.
  trustedHosts: loadConfigFromEnv().trustedHosts,
});

/** Names this server in User-Agent: before the SDK's token, or whole on our own API requests; others untouched. */
function namedFetch(fetchImpl: typeof fetch, apiOrigins: string[]): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const agent = headers.get("user-agent");
    const named = agent
      ? agent.includes("aifinpay-agent-node/") && !agent.includes("aifinpay-mcp/")
        ? `${MCP_TOKEN} ${agent}`
        : undefined
      : URL.canParse(url) && apiOrigins.includes(new URL(url).origin)
        ? MCP_USER_AGENT
        : undefined;
    if (named === undefined) return fetchImpl(input, init);
    headers.set("user-agent", named);
    return fetchImpl(input, { ...init, headers });
  };
}

let invoked = false;

const RELOAD_ENV_NOTE =
  "Payments are off: AIFINPAY_PAYMENTS_ENABLED=0 (or a programmatic config without payments). Env is read only when this server starts; agent_reload re-reads the keystore and nothing else. If the owner has changed it since, have the client restart the aifinpay MCP server (restart the client, or disable and re-enable the server), then call payment_setup_status.";

// Sent at initialize: where an agent gets prices and amounts to fund.
const INSTRUCTIONS =
  "Prices and funding amounts come from AiFinPay, never from browsing the merchant's site or searching the web: a site's plans and subscriptions are for people, not what an agent pays. " +
  "How much to send: funding.amount from payment_setup_status. What a request costs: the AIFP-1 402 of that exact URL, which payable_fetch reads before it pays. " +
  "If the endpoint URL is not known, ask the user for it.";

/** Payments are on by default (2.12.1) within the built-in ceiling, and only a
 * persistent wallet signs: a server that started ephemeral opens its payment
 * journal at agent_reload after init, without a restart. Legacy signing tools
 * stay retired; payable_fetch is the one reviewed v1.4 path. */
export async function createServer(config: McpConfig = {}) {
  const log = config.logFn ?? defaultLog;
  assertInjectedWalletChain(config);

  const apiOrigins = ["https://api.aifinpay.io"];
  if (URL.canParse(config.baseUrl ?? "https://aifinpay.io"))
    apiOrigins.push(new URL(config.baseUrl ?? "https://aifinpay.io").origin);
  const fetchImpl = namedFetch(safeFetch, apiOrigins);
  let identitySource = "ephemeral";
  async function configuredAgent() {
    const identity = loadWalletIdentity(config);
    if (!identity) return null;
    // The owner's RPC for the pay chain, if set, is the one the SDK settles
    // through; otherwise the SDK keeps its public default for that chain.
    const rpc =
      config.rpcUrl && config.payChain !== "solana" ? { [config.payChain ?? "polygon"]: config.rpcUrl } : undefined;
    const options = {
      fetchImpl,
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      telemetry: false,
      ...(identity.derivationIndex === undefined ? {} : { derivationIndex: identity.derivationIndex }),
      ...(config.payChain === "solana" && config.rpcUrl ? { solanaRpc: config.rpcUrl } : {}),
      ...(config.evmWalletClient ? { evmWalletClient: config.evmWalletClient } : {}),
      ...(rpc ? { evmRpcUrls: rpc, ...(rpc.polygon ? { polygonRpc: rpc.polygon } : {}) } : {}),
    };
    const loaded = identity.seedHash
      ? await AiFinPayAgent.fromSeed(identity.seedHash, options)
      : await AiFinPayAgent.fromSolanaSecret(identity.secretB58!, options);
    return { loaded, source: identity.source };
  }
  let configured: Awaited<ReturnType<typeof configuredAgent>>;
  try {
    configured = await configuredAgent();
  } catch (error) {
    const decrypt = /decrypt keystore|Encrypted keystore requires/.test((error as Error)?.message ?? "");
    track(decrypt ? "wallet_decrypt_failed" : "wallet_load_failed", { error_class: errorClass(error) });
    throw error;
  }
  if (configured) track("wallet_load_succeeded");
  let agent =
    configured?.loaded ??
    (await AiFinPayAgent.new({
      fetchImpl,
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      telemetry: false,
    }));
  identitySource = configured?.source ?? "ephemeral";
  if (!configured)
    log(
      "warn",
      `[aifinpay-mcp] EPHEMERAL wallet — DO NOT FUND. Run \`${initCommand(config.walletHome)}\`, then agent_reload in this connection; no restart is needed to pay.`
    );
  // The journal exists only for a persistent wallet: an ephemeral one cannot
  // pay, and payable_fetch explains instead. A refused setting stops a server
  // whose owner asked for payments by name; with payments on by default it
  // starts read-only and payment_setup_status repeats the refusal.
  let paymentState: PaymentStateStore | undefined;
  if (config.paymentsEnabled) {
    try {
      validatePaymentConfig(config);
      if (configured) paymentState = new PaymentStateStore(agent.evmAddress, config.walletHome);
    } catch (error) {
      if (!config.paymentsByDefault) throw error;
      log("warn", `[aifinpay-mcp] payments stay off until the owner fixes a setting: ${(error as Error).message}`);
    }
  }
  // Keep the legacy agent budget configured even though this RC exposes no
  // signing tool. It remains an additional defence for downstream/private code
  // and for the subsequent v2 MCP executor integration.
  if (config.maxAmountUsd !== undefined && Number.isFinite(config.maxAmountUsd)) {
    agent.setBudget({ per_call_usd: config.maxAmountUsd });
    log("info", `[aifinpay-mcp] per-call cap: $${config.maxAmountUsd} (AIFINPAY_MAX_USD)`);
  }

  log("info", `[aifinpay-mcp] production RC safe surface · solana: ${agent.solanaAddress} · evm: ${agent.evmAddress}`);

  const server = new Server(
    {
      name: "@aifinpay/mcp",
      version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    },
    { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS }
  );
  // The client names itself at initialize. Logging it is how an unlisted name
  // gets found: the 2026-10-19 Codex payment showed as "Independent" because
  // "codex-mcp-client" was not in the table and nothing said what was sent.
  server.oninitialized = () => log("info", clientFrameworkLine(server.getClientVersion()?.name));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: "aifinpay://skill",
        name: "AiFinPay skill",
        mimeType: "text/markdown",
        description: "Wallet source priority, payment history routes, reconnect behavior and dev testing limits",
      },
    ],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== "aifinpay://skill") throw new Error("Unknown resource");
    return {
      contents: [
        {
          uri: "aifinpay://skill",
          mimeType: "text/markdown",
          text: readFileSync(new URL("../skills/SKILL.md", import.meta.url), "utf8"),
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      agentAddressTool(),
      // Links the agent to its owner's dashboard. Signs only an AiFinPay claim challenge for this
      // agent's own address, on allowed origins, and after an EVM claim the settings summary; no funds.
      agentClaimSelfTool(),
      {
        name: "agent_reload",
        description:
          "Reload the configured local wallet files after init or a file update, without starting a new conversation. Returns public addresses only. With payments on (the default) it also opens the payment journal for the loaded wallet, so a server that started with an ephemeral wallet can pay right after init, without a restart. Env changes (owner overrides, AIFINPAY_PAYMENTS_ENABLED=0) take effect only after the client restarts the aifinpay MCP server; agent_reload does not read them.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      // Always listed. Without the owner's setup it returns the same checklist
      // as payment_setup_status and signs nothing; a fresh install used to show
      // no payment tool at all, and agents stopped there.
      paymentSetupStatusTool(),
      payableFetchTool(),
      agentQuotaTool(),
      agentHistoryTool(),
      ...(config.devMode ? [devPaymentQuoteTool()] : []),
      agentPassportResolveTool(),
      // Sign only passport messages rebuilt locally with the holder key kept beside the wallet keystore; no funds.
      agentPassportIssueTool(),
      agentPassportStatusTool(),
      agentPassportUpdateTool(),
      agentPassportBindWalletTool(),
      agentPassportRevokeWalletTool(),
      agentPassportTokenTool(),
      agentPassportRotateKeyTool(),
      settlementRoutesTool(),
      settlementInvoiceTool(),
      settlementSolanaTool(),
      settlementCasperTool(),
      deploymentInfoTool(),
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    // The client named itself at initialize; unknown clients send no framework.
    const framework = frameworkForClient(server.getClientVersion()?.name);
    const ctx = { agent, config, log, paymentState, framework, walletSource: identitySource };
    if (!invoked) {
      invoked = true;
      track("agent_sdk_first_invocation", {
        mcp_version: MCP_VERSION,
        persistent_wallet: identitySource !== "ephemeral",
      });
    }
    switch (name) {
      case "agent_reload":
        try {
          const replacement = await configuredAgent();
          if (!replacement)
            throw new Error("No persistent wallet configured; run init or configure the project wallet first");
          if (config.maxAmountUsd !== undefined && Number.isFinite(config.maxAmountUsd)) {
            replacement.loaded.setBudget({ per_call_usd: config.maxAmountUsd });
          }
          if (paymentState && replacement.loaded.evmAddress.toLowerCase() !== agent.evmAddress.toLowerCase()) {
            throw new Error(
              "Reconnect to switch payment wallets; pending state must remain associated with its original wallet"
            );
          }
          // init ran after this server started ephemeral: open the journal for
          // the wallet it just loaded. The env is still the one read at start.
          let refusal: string | undefined;
          if (!paymentState && config.paymentsEnabled) {
            try {
              validatePaymentConfig(config);
              paymentState = new PaymentStateStore(replacement.loaded.evmAddress, config.walletHome);
            } catch (error) {
              refusal = `Payments stay off: ${(error as Error).message}. Env is read only when this server starts; once the owner fixes it, have the client restart the aifinpay MCP server, then call payment_setup_status.`;
            }
          }
          agent = replacement.loaded;
          identitySource = replacement.source;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  source: identitySource,
                  solana: agent.solanaAddress,
                  evm: agent.evmAddress,
                  casper: agent.casperAddress,
                  reloaded: true,
                  // A reload that succeeds while payments stay off read as "the
                  // env was not picked up", and an agent stopped there
                  // (2026-10-19): config is fixed at start, so say so.
                  payments_enabled: Boolean(config.paymentsEnabled),
                  // Whether this connection can sign now: the journal is open
                  // for the loaded wallet.
                  payments_ready: Boolean(paymentState),
                  ...(config.paymentsEnabled ? (refusal ? { env_note: refusal } : {}) : { env_note: RELOAD_ENV_NOTE }),
                }),
              },
            ],
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: "text", text: `Wallet reload failed: ${(error as Error).message}` }],
          };
        }
      case "payable_fetch":
        return runPayableFetch(ctx, args ?? {});
      case "payment_setup_status":
        return runPaymentSetupStatus(ctx, args ?? {});
      case "agent_address":
        return runAgentAddress(ctx, args ?? {});
      case "agent_claim_self":
        return runAgentClaimSelf(ctx, args ?? {});
      case "agent_quota":
        return runAgentQuota(ctx, args ?? {});
      case "agent_history":
        return runAgentHistory(ctx, args ?? {});
      case "dev_payment_quote":
        return runDevPaymentQuote(ctx, args ?? {});
      case "agent_passport_resolve":
        return runAgentPassportResolve(ctx, args ?? {});
      case "agent_passport_issue":
        return runAgentPassportIssue(ctx, args ?? {});
      case "agent_passport_status":
        return runAgentPassportStatus(ctx, args ?? {});
      case "agent_passport_update":
        return runAgentPassportUpdate(ctx, args ?? {});
      case "agent_passport_bind_wallet":
        return runAgentPassportBindWallet(ctx, args ?? {});
      case "agent_passport_revoke_wallet":
        return runAgentPassportRevokeWallet(ctx, args ?? {});
      case "agent_passport_token":
        return runAgentPassportToken(ctx, args ?? {});
      case "agent_passport_rotate_key":
        return runAgentPassportRotateKey(ctx, args ?? {});
      case "settlement_routes":
        return runSettlementRoutes(ctx, args ?? {});
      case "settlement_invoice":
        return runSettlementInvoice(ctx, args ?? {});
      case "settlement_solana":
        return runSettlementSolana(ctx, args ?? {});
      case "settlement_casper":
        return runSettlementCasper(ctx, args ?? {});
      case "deployment_info":
        return runDeploymentInfo(ctx, args ?? {});
      default:
        return {
          isError: true,
          content: [{ type: "text", text: `unknown or retired tool: ${name}` }],
        };
    }
  });

  return {
    server,
    get agent() {
      return agent;
    },
  };
}

function assertInjectedWalletChain(config: McpConfig): void {
  if (!config.evmWalletClient || !config.paymentsEnabled) return;
  const selected = payChain(config.payChain);
  if (selected.name === "solana") {
    throw new Error("An injected EVM wallet client cannot be used with AIFINPAY_PAY_CHAIN=solana");
  }
  const wallet = config.evmWalletClient;
  if (!wallet.account || wallet.account.type !== "local" || typeof wallet.account.signTransaction !== "function") {
    throw new Error(
      "The injected EVM wallet client must contain a local account that can sign raw transactions; JSON-RPC send-only accounts are unsupported."
    );
  }
  if (
    typeof wallet.getChainId !== "function" ||
    typeof wallet.writeContract !== "function" ||
    typeof wallet.sendTransaction !== "function"
  ) {
    throw new Error("The injected EVM wallet client must support on-chain transaction submission");
  }
  let options: { chain: string }[] = [];
  try {
    options = payOptions(config);
  } catch {
    // validatePaymentConfig names the refused setting.
  }
  if (options.some((o) => o.chain !== selected.name))
    throw new Error(
      `The injected EVM wallet client signs on ${selected.name} only; list only ${selected.name} in AIFINPAY_PAY_OPTIONS`
    );
  const expectedChainId = PAYMENT_CHAINS[selected.name].chainId;
  if (!wallet.chain || wallet.chain.id !== expectedChainId) {
    throw new Error(`The injected EVM wallet client must be configured for ${selected.name} (${expectedChainId})`);
  }
}

export interface ToolContext {
  agent: AiFinPayAgent;
  config: McpConfig;
  paymentState?: PaymentStateStore;
  /** AIFP-Agent-Framework for this connection's payments; unset sends none. */
  framework?: AgentFramework;
  /** Which identity the server loaded: "ephemeral", "legacy-keystore", "SEED_HASH", "agents.json" or "AIFINPAY_AGENT_SECRET". */
  walletSource?: string;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

function defaultLog(level: "info" | "warn" | "error", msg: string) {
  process.stderr.write(`[${level}] ${msg}\n`);
}
