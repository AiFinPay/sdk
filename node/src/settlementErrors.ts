import type { Hex } from "viem";

export class SettlementProtocolError extends Error {
  constructor(
    message: string,
    public readonly code = "settlement_protocol_error"
  ) {
    super(message);
    this.name = "SettlementProtocolError";
  }
}

/** Broadcast succeeded but confirmation is unknown. Keep this hash and check
 * it before retrying; a timeout is not evidence that no money moved. */
export class SettlementConfirmationPendingError extends SettlementProtocolError {
  constructor(
    public readonly txHash: Hex,
    public readonly stage: "approval" | "settlement"
  ) {
    super(
      `transaction ${txHash} was broadcast but confirmation is unavailable; recover this transaction before retrying`,
      "confirmation_pending"
    );
    this.name = "SettlementConfirmationPendingError";
  }
}
