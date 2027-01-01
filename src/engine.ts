/** Starts the WebAssembly engine and talks to it. engine/src/api.rs describes the calls. */
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, join, littleEndian, unhex } from "./bytes.ts";
import { ENGINE_HASH } from "./engine-hash.ts";
import { MoneroError, type MoneroErrorCode } from "./errors.ts";

const OP = { open: 1, scan: 2, distribution: 3, ring: 4, sign: 5, close: 6, proof: 7, place: 8 } as const;

interface Exports {
  memory: WebAssembly.Memory;
  reserve(length: number): number;
  call(op: number, at: number, length: number): number;
  release(at: number): void;
}

/** How the engine's own codes are told to the outside. The ones not listed mean a bug, on our side or a node's. */
const CODES: Partial<Record<string, MoneroErrorCode>> = {
  network_upgraded: "network_upgraded",
  bad_address: "bad_address",
  bad_key: "bad_key",
  not_ours: "bad_key",
  bad_block: "bad_node",
  bad_distribution: "bad_node",
  bad_output: "bad_node",
  not_enough: "not_enough",
  too_large: "too_many_coins",
};

export interface FoundCoin {
  raw: string;
  key: string;
  keyImage: string;
  txid: string;
  output: number;
  globalIndex: string;
  amount: string;
  address: number;
  unlockBlock: number | null;
  unlockTime: number | null;
}
export interface ScannedBlock {
  height: number;
  hash: string;
  prev: string;
  time: number;
  coins: FoundCoin[];
  spent: string[];
}
/** `inputs`: the key images of all coins the transaction spends, ours or not. */
export type ProvenTransaction = ScannedBlock & { txid: string; inputs: string[] };
/**
 * A transaction and what proves it: its id follows from its bytes, and the block's hash from the ids in it. Hex, except
 * for the numbers. Anyone can make one from public data, and it says nothing about whom it concerns.
 */
export interface TransactionProof {
  txid: string;
  height: number;
  /** The block's hash. Whether that block is in the chain has to be asked. */
  hash: string;
  block: string;
  /** The transaction's place among the block's, without the block reward. */
  place: number;
  /** Outputs of the block before it, the reward's included. */
  before: number;
  /** The transaction without signatures, and their hash. */
  transaction: string;
  leftOut: string;
}
export interface RingMember {
  index: string;
  key: string;
  commitment: string;
  unlocked: boolean;
}
export interface SignedTransaction {
  transaction: string;
  txid: string;
  amount: string;
  fee: string;
  transactionKey: string;
}

const proofBytes = ({ block, place, before, transaction, leftOut }: TransactionProof) => {
  const raw = unhex(block);
  return join(littleEndian(raw.length, 4), raw, littleEndian(place, 4), littleEndian(before, 8), unhex(leftOut), unhex(transaction));
};

export class Engine {
  private constructor(private exports: Exports | null) {}

  /** Runs the file only when it is, byte for byte, the one this version was built and tested with. */
  static async start(file: Uint8Array<ArrayBuffer>) {
    if (hex(sha256(file)) !== ENGINE_HASH) throw new MoneroError("engine_damaged", "The Monero engine file is damaged or from another version.");
    // No imports: it can compute, but not reach the network, the page, or a clock.
    const { instance } = await WebAssembly.instantiate(file, {});
    return new Engine(instance.exports as unknown as Exports);
  }

  private call<T>(op: number, input: Uint8Array): T {
    if (!this.exports) throw new MoneroError("engine_damaged", "The Monero engine has stopped.");
    const { reserve, call, release } = this.exports;
    let answer: { ok: T } | { error: string; detail: string };
    try {
      const at = reserve(input.length);
      new Uint8Array(this.exports.memory.buffer, at, input.length).set(input);
      const out = call(op, at, input.length);
      // The memory may have grown, so look at it anew.
      const { buffer } = this.exports.memory;
      const length = new DataView(buffer).getUint32(out, true);
      answer = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, out + 4, length))) as typeof answer;
      release(out);
    } catch {
      // It panicked. What it was doing is unknown, so nothing it holds can be used again.
      this.exports = null;
      throw new MoneroError("engine_damaged", "The Monero engine has stopped.");
    }
    if ("error" in answer) throw new MoneroError(CODES[answer.error] ?? "unsignable", answer.detail);
    return answer.ok;
  }

  private ask<T>(op: number, request: object) {
    const input = new TextEncoder().encode(JSON.stringify(request));
    try {
      return this.call<T>(op, input);
    } finally {
      input.fill(0);
    }
  }

  /** The keys go in as bytes, and the copy made for it is wiped. */
  open(request: { spendKey: Uint8Array; viewKey: Uint8Array; lastAddress: number; keyImages: string[] }) {
    const { spendKey, viewKey, lastAddress, keyImages } = request;
    const input = join(spendKey, viewKey, littleEndian(lastAddress, 4), ...keyImages.map((image) => unhex(image)));
    try {
      return this.call<{ address: string }>(OP.open, input);
    } finally {
      input.fill(0);
    }
  }

  scan(frame: Uint8Array) {
    return this.call<ScannedBlock>(OP.scan, frame);
  }

  /** Reads one transaction. What it says about `hash` and `height` is worked out from the bytes. */
  proof(proof: TransactionProof) {
    return this.call<ProvenTransaction>(OP.proof, proofBytes(proof));
  }

  /** Where in the chain the transaction's output with this key is. Takes no keys of ours. */
  place(proof: TransactionProof, outputKey: string) {
    return this.call<string>(OP.place, join(unhex(outputKey), proofBytes(proof)));
  }

  /** `counts`: for each block from `first` to `tip`, how many outputs it added, as varints. */
  distribution({ tip, first, base, counts }: { tip: number; first: number; base: bigint; counts: Uint8Array }) {
    const input = new Uint8Array(24 + counts.length);
    input.set(littleEndian(tip, 8), 0);
    input.set(littleEndian(first, 8), 8);
    input.set(littleEndian(base, 8), 16);
    input.set(counts, 24);
    return BigInt(this.call<string>(OP.distribution, input));
  }

  /** `tip`: the newest block when this coin's decoys were first chosen. With the same tip and seed they are the same again. */
  ring(request: { coin: string; height: number; tip: number; seed: string; outputs: RingMember[] }) {
    return this.ask<{ need: string[] } | { ring: string }>(OP.ring, request);
  }

  /** What `ring` will need for the coin at this place with this seed. For a coin that can't be read yet. */
  ringNeeds(request: { index: string; height: number; tip: number; seed: string; outputs: RingMember[] }) {
    return this.ask<{ need: string[] } | { ready: true }>(OP.ring, request);
  }

  sign(request: { rings: string[]; network: string; address: string; amount: string | null; feePerByte: string; feeRounding: string; seed: string }) {
    return this.ask<SignedTransaction>(OP.sign, request);
  }

  /** Forgets the keys, and overwrites everything the engine had in memory. */
  close() {
    if (!this.exports) return;
    const { memory } = this.exports;
    try {
      this.ask(OP.close, {});
    } finally {
      this.exports = null;
      new Uint8Array(memory.buffer).fill(0);
    }
  }
}
