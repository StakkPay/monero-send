/**
 * The last look before a transaction may leave: does it do exactly what was asked, and nothing else?
 *
 * It shares no code with the engine that built it, and starts from the finished bytes. The only thing taken over is the
 * transaction's private key, and that proves itself: with a wrong one nothing below would fit. For every coin of ours,
 * an output that isn't exactly the recipient's or ours would be money lost, so there are exactly two outputs and each
 * has to open to a known owner and amount.
 */
import { readAddress, type Address, type Network } from "./address.ts";
import { fromLittleEndian, sameBytes, unhex, xor } from "./bytes.ts";
import { commit, G, H, outputSecrets, paymentIdPad, readPoint, readScalar, sharedPoint } from "./curve.ts";
import { MoneroError } from "./errors.ts";
import { readTransaction, type ReadTransaction, type TransactionOutput } from "./transaction.ts";

/** The most ever paid as a fee, whatever nodes say. */
export interface FeeLimit {
  /** Piconero per byte. The usual price in 2026 is 20,000 to 80,000. */
  perByte: bigint;
  /** Piconero for one transaction. */
  total: bigint;
}
/** 20 times the usual price, and 0.1 XMR. */
export const FEE_LIMIT: FeeLimit = { perByte: 1_600_000n, total: 100_000_000_000n };

export interface SpentCoin {
  keyImage: string;
  globalIndex: string;
  amount: string;
}

export interface Wanted {
  network: Network;
  /** The recipient's address as the person entered it. */
  address: string;
  /** Piconero for the recipient, or null for everything the coins hold, less the fee. */
  amount: bigint | null;
  coins: SpentCoin[];
  /** The wallet's own main address, where the change goes, and its private view key. */
  ownAddress: string;
  viewKey: Uint8Array;
  feeLimit?: FeeLimit;
}

export interface Checked {
  id: string;
  amount: bigint;
  fee: bigint;
  change: bigint;
}

function demand(holds: boolean, what: string): asserts holds {
  if (!holds) throw new MoneroError("check_failed", `The finished transaction is wrong: ${what}. Nothing was sent.`);
}

/** The amount an output pays this owner, or null when it isn't theirs or can't be spent by them as it stands. */
function opens(output: TransactionOutput, place: number, owner: Address, shared: Uint8Array) {
  const secrets = outputSecrets(shared, place);
  const key = G.multiply(secrets.scalar).add(owner.spend).toBytes();
  if (!sameBytes(key, output.key) || output.viewTag !== secrets.viewTag) return null;
  const amount = fromLittleEndian(xor(output.hiddenAmount, secrets.amountPad));
  return sameBytes(commit(secrets.mask, amount).toBytes(), output.commitment) ? amount : null;
}

function checkInputs(tx: ReadTransaction, coins: SpentCoin[]) {
  demand(tx.inputs.length === coins.length, "it spends another number of coins");
  const left = new Map(coins.map((coin) => [coin.keyImage, coin]));
  demand(left.size === coins.length, "a coin was chosen twice");
  for (const input of tx.inputs) {
    const coin = left.get(input.keyImage);
    demand(coin !== undefined, "it spends a coin that wasn't chosen");
    demand(input.ring.includes(BigInt(coin.globalIndex)), "a ring leaves out its coin");
    left.delete(input.keyImage);
  }
}

/**
 * Which output is the recipient's and which is ours, and what they hold. Whoever pays their own main address owns both,
 * so there may be two ways to see it; `fits` tells the one that was asked for.
 */
function checkOutputs(tx: ReadTransaction, recipient: Address, own: Address, transactionKey: bigint, viewKey: bigint, fits: (amount: bigint, change: bigint) => boolean) {
  const publicKey = (recipient.kind === "subaddress" ? recipient.spend : G).multiply(transactionKey);
  demand(sameBytes(publicKey.toBytes(), tx.publicKey), "its key doesn't belong to the payment");
  const theirs = sharedPoint(transactionKey, recipient.view);
  const ours = sharedPoint(viewKey, readPoint(tx.publicKey));
  const paymentId = xor(tx.hiddenPaymentId, paymentIdPad(theirs));
  demand(sameBytes(paymentId, recipient.paymentId ?? new Uint8Array(8)), "it carries another payment ID");

  const ways = ([[0, 1], [1, 0]] as const).flatMap(([paid, back]) => {
    const amount = opens(tx.outputs[paid]!, paid, recipient, theirs);
    const change = opens(tx.outputs[back]!, back, own, ours);
    return amount === null || change === null ? [] : [{ amount, change }];
  });
  demand(ways.length > 0, "one of its outputs is neither the recipient's nor ours");
  const way = ways.find(({ amount, change }) => fits(amount, change));
  demand(way !== undefined, "it pays another amount");
  return way;
}

/** Hidden amounts add up when the commitments do. The network checks this too, but here it costs nothing. */
function checkBalance(tx: ReadTransaction) {
  const sum = (points: Uint8Array[]) => points.map(readPoint).reduce((total, point) => total.add(point));
  const out = sum(tx.outputs.map((output) => output.commitment)).add(H.multiply(tx.fee));
  demand(sum(tx.pseudoOutputs).equals(out), "its amounts don't add up");
}

function check(bytes: Uint8Array, transactionKey: string, wanted: Wanted): Checked {
  const tx = readTransaction(bytes);
  demand(tx.unlock === 0n, "it locks the money");
  checkInputs(tx, wanted.coins);

  const recipient = readAddress(wanted.address, wanted.network);
  const own = readAddress(wanted.ownAddress, wanted.network);
  const viewKey = readScalar(wanted.viewKey);
  demand(own.kind === "standard" && G.multiply(viewKey).equals(own.view), "the change address isn't ours");
  const fits = (paid: bigint, back: bigint) => (wanted.amount === null ? paid > 0n && back === 0n : paid === wanted.amount);
  const { amount, change } = checkOutputs(tx, recipient, own, readScalar(unhex(transactionKey)), viewKey, fits);

  const { perByte, total: mostFee } = wanted.feeLimit ?? FEE_LIMIT;
  demand(tx.fee > 0n && tx.fee <= mostFee && tx.fee <= perByte * BigInt(tx.bytes), "the fee is far too high");
  const total = wanted.coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
  demand(amount + change + tx.fee === total, "it doesn't add up to the coins spent");
  checkBalance(tx);
  return { id: tx.id, amount, fee: tx.fee, change };
}

/** Returns what the transaction does, or throws `check_failed`. */
export function checkTransaction(bytes: Uint8Array, transactionKey: string, wanted: Wanted): Checked {
  try {
    return check(bytes, transactionKey, wanted);
  } catch (error) {
    if (error instanceof MoneroError) throw error;
    throw new MoneroError("check_failed", `The finished transaction can't be read: ${error instanceof Error ? error.message : "unknown"}. Nothing was sent.`);
  }
}
