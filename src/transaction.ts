/**
 * Reads a finished transaction of the one kind this package makes: ring signatures of 16, a Bulletproof+ for the amounts.
 * Anything else, down to one extra byte, is refused. Formats: src/cryptonote_basic/cryptonote_basic.h and
 * src/ringct/rctTypes.h; the id: calculate_transaction_hash in src/cryptonote_basic/cryptonote_format_utils.cpp.
 */
import { hex, Reader } from "./bytes.ts";
import { keccak } from "./curve.ts";

export const RING_SIZE = 16;
const CLSAG_AND_BULLETPROOF_PLUS = 6;
/** A Bulletproof+ for 2 amounts of 64 bits halves log2(2 · 64) times. */
const ROUNDS = 7;

export interface TransactionInput {
  /** Places in the chain of the 16 outputs, one of which is spent. */
  ring: bigint[];
  keyImage: string;
}
export interface TransactionOutput {
  key: Uint8Array;
  viewTag: number;
  hiddenAmount: Uint8Array;
  commitment: Uint8Array;
}
export interface ReadTransaction {
  id: string;
  unlock: bigint;
  inputs: TransactionInput[];
  outputs: TransactionOutput[];
  /** The transaction's public key, and the 8 hidden bytes every ordinary payment carries. */
  publicKey: Uint8Array;
  hiddenPaymentId: Uint8Array;
  fee: bigint;
  /** One commitment per input. Together they equal the outputs' and the fee. */
  pseudoOutputs: Uint8Array[];
  bytes: number;
}

function expect(found: number | bigint, wanted: number, what: string) {
  if (BigInt(found) !== BigInt(wanted)) throw new RangeError(`unexpected ${what}`);
}

function readInput(from: Reader): TransactionInput {
  expect(from.byte(), 2, "kind of input");
  expect(from.varint(), 0, "visible amount");
  expect(from.varint(), RING_SIZE, "ring size");
  let place = 0n;
  const ring = Array.from({ length: RING_SIZE }, (_, i) => {
    const step = from.varint();
    if (i && !step) throw new RangeError("the same ring member twice");
    return (place += step);
  });
  return { ring, keyImage: from.hex(32) };
}

function readOutput(from: Reader) {
  expect(from.varint(), 0, "visible amount");
  expect(from.byte(), 3, "kind of output");
  return { key: from.take(32), viewTag: from.byte() };
}

function readExtra(from: Reader) {
  expect(from.byte(), 1, "extra field");
  const publicKey = from.take(32);
  expect(from.byte(), 2, "extra field");
  expect(from.varint(), 9, "extra field");
  expect(from.byte(), 1, "extra field");
  const hiddenPaymentId = from.take(8);
  from.end();
  return { publicKey, hiddenPaymentId };
}

/** The proofs, whose mathematics the engine verified and the network will again. Here only their shape counts. */
function readProofs(from: Reader, inputs: number) {
  expect(from.varint(), 1, "number of range proofs");
  from.take(6 * 32);
  for (let side = 0; side < 2; side += 1) {
    expect(from.varint(), ROUNDS, "range proof");
    from.take(ROUNDS * 32);
  }
  // Per input: 16 responses, the first challenge, and D.
  from.take(inputs * (RING_SIZE + 2) * 32);
  return Array.from({ length: inputs }, () => from.take(32));
}

export function readTransaction(bytes: Uint8Array): ReadTransaction {
  const from = new Reader(bytes);
  expect(from.varint(), 2, "version");
  const unlock = from.varint();
  const inputCount = from.count();
  if (!inputCount || inputCount > bytes.length) throw new RangeError("unexpected number of inputs");
  const inputs = Array.from({ length: inputCount }, () => readInput(from));
  expect(from.varint(), 2, "number of outputs");
  const heads = [readOutput(from), readOutput(from)];
  const extra = readExtra(new Reader(from.take(from.count())));
  const prefixEnd = from.at;

  expect(from.byte(), CLSAG_AND_BULLETPROOF_PLUS, "kind of signature");
  const fee = from.varint();
  const hiddenAmounts = heads.map(() => from.take(8));
  const commitments = heads.map(() => from.take(32));
  const baseEnd = from.at;

  const pseudoOutputs = readProofs(from, inputCount);
  from.end();

  const parts = [bytes.subarray(0, prefixEnd), bytes.subarray(prefixEnd, baseEnd), bytes.subarray(baseEnd)];
  return {
    id: hex(keccak(...parts.map((part) => keccak(part)))),
    unlock,
    inputs,
    outputs: heads.map((head, i) => ({ ...head, hiddenAmount: hiddenAmounts[i]!, commitment: commitments[i]! })),
    ...extra,
    fee,
    pseudoOutputs,
    bytes: bytes.length,
  };
}
