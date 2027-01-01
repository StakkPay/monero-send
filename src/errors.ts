/** Every way this package refuses. `code` is for the program, the message for a developer; neither ever holds a key. */
export type MoneroErrorCode =
  /** The network has new rules this version doesn't know. Nothing is wrong with the money; the software needs an update. */
  | "network_upgraded"
  /** The address can't be read, or is of a kind that can't be paid. */
  | "bad_address"
  /** The address belongs to another Monero network. */
  | "wrong_network"
  /** The coins that can be spent now don't cover the amount and the fee. */
  | "not_enough"
  /** It would take more coins than fit in one transaction. */
  | "too_many_coins"
  /** The fee the nodes ask for is far above anything normal. */
  | "fee_too_high"
  /** A coin was already spent, by another device or another wallet with the same keys. */
  | "already_spent"
  /** Too few nodes answered, or they said different things. */
  | "nodes_disagree"
  /** A node's answer can't be read or is provably wrong. */
  | "bad_node"
  /** The chain switched to another branch while it was read. Start over. */
  | "chain_moved"
  /** The WebAssembly file isn't the one this version was built with, or it stopped working. */
  | "engine_damaged"
  /** The keys don't belong to this wallet, or aren't keys. */
  | "bad_key"
  /** The saved state can't be read. */
  | "bad_state"
  /** The finished transaction isn't what was asked for. It must not be sent. */
  | "check_failed"
  /** The engine refused to sign. */
  | "unsignable";

export class MoneroError extends Error {
  override name = "MoneroError";
  constructor(
    readonly code: MoneroErrorCode,
    message: string,
    /** With `not_enough` and `too_many_coins`: about how much could be sent now, in piconero. */
    readonly most?: bigint,
  ) {
    super(message);
  }
}
