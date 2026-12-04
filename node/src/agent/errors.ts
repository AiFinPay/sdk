/** Errors thrown by the unified agent. */
import { AiFinPayError } from "../lib/errors.js";
import { ChainId } from "./types.js";

// ── Errors ─────────────────────────────────────────────────────────────────

export class ProviderUnknownError extends AiFinPayError {}
export class WrongChainBalanceError extends AiFinPayError {
  constructor(
    public has: ChainId[],
    public needed: ChainId,
    msg: string
  ) {
    super(msg);
  }
}
export class InsufficientFundsError extends AiFinPayError {
  /**
   * `details` carries the native amounts, which are what the caller acts on —
   * the USD figures depend on a price feed that may be unavailable, and an
   * error about missing funds is the worst possible place to invent a number.
   */
  constructor(
    public needed_usd: number,
    public available_usd: number,
    msg: string,
    public readonly details?: {
      address: string;
      chain: string;
      symbol: string;
      needed_wei: string;
      available_wei: string;
    }
  ) {
    super(msg);
  }
}
export class BudgetCapExceededError extends AiFinPayError {
  constructor(
    public kind: "daily" | "per_call",
    msg: string
  ) {
    super(msg);
  }
}
export class SettlementError extends AiFinPayError {
  constructor(
    public reason: string,
    public txHash?: string
  ) {
    super(`Settlement failed: ${reason}${txHash ? ` (tx ${txHash})` : ""}`);
  }
}
export class SessionExpiredError extends AiFinPayError {
  constructor(public session_id: string) {
    super(`Session ${session_id} expired or closed`);
  }
}
