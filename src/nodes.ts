/**
 * What is asked of Monero nodes, and how their answers are read. A node may be wrong, behind, or out to do harm, so
 * nothing here is believed for its own sake: which blocks there are is proven by their hashes, and what has no proof
 * (what is in a transaction, where outputs are) has to be told alike by several nodes.
 */
import { hex, join, littleEndian, sameBytes } from "./bytes.ts";
import { readEpee, writeEpee, type EpeeObject, type EpeeValue } from "./epee.ts";
import type { RingMember } from "./engine.ts";
import { MoneroError } from "./errors.ts";

/** Everything this package ever asks a node, so whoever passes the questions on can refuse all others. */
export type NodeRoute = "get_blocks.bin" | "get_outs.bin" | "get_output_distribution.bin" | "is_key_image_spent" | "json_rpc";

/** Sends one question to one node and returns the answer's body. Throws when there is none. */
export type MoneroNode = (route: NodeRoute, body: Uint8Array<ArrayBuffer>) => Promise<Uint8Array>;

export interface MoneroTip {
  height: number;
  hash: string;
  /** Seconds since 1970, set by the block's miner. */
  time: number;
}

/** The way to the network. Whoever provides it decides which nodes to trust; this package decides how little. */
export interface Chain {
  /** The newest block that `votes` nodes agree on, and nodes that have it. */
  tip(): Promise<MoneroTip & { nodes: MoneroNode[] }>;
  /** The hash of an earlier block, as `votes` nodes tell it. */
  hash(height: number): Promise<string>;
  /** For each of these blocks, whether `votes` nodes have it in their chain. */
  inChain(blocks: { height: number; hash: string }[]): Promise<boolean[]>;
  /**
   * How many outputs each block added, up to some block too deep to be taken back, as `votes` nodes told it. It is 3 MB
   * and the same for everybody, so a copy can be kept. What came after it is asked for each time. Null: ask for all of it.
   */
  past?(): Promise<(OutputCounts & { last: number }) | null>;
  /** How many nodes have to say the same. Two or more, unless the only node is your own. */
  votes: number;
}

const bad = (what: string) => new MoneroError("bad_node", `A Monero node sent ${what}.`);

/** Reads an answer, whatever is in it. */
function reading<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw error instanceof MoneroError ? error : bad(what);
  }
}

/** A node that takes longer isn't waited for alone: the next one is asked too. Blocks on a slow line take seconds. */
const LATE_MS = 8000;
/** The same for questions with a small answer. */
export const LATE_SMALL_MS = 3000;

/**
 * Asks one node after another until `votes` gave the same answer. Only as many at once as could settle it, and one more
 * each time an answer is late, so a node that never answers can't stop everything.
 */
export function agreed<T>(nodes: MoneroNode[], votes: number, ask: (node: MoneroNode) => Promise<T>, same: (a: T, b: T) => boolean, late = LATE_MS): Promise<T[]> {
  const camps: T[][] = [];
  let next = 0;
  let open = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T[]>((resolve, reject) => {
    const hear = (answer: T) => {
      const camp = camps.find(([first]) => same(first!, answer));
      if (camp) camp.push(answer);
      else camps.push([answer]);
    };
    const askMore = (count: number) => {
      for (const node of nodes.slice(next, next + count)) {
        open += 1;
        void (async () => hear(await ask(node)))().catch(() => undefined).then(() => ((open -= 1), goOn()));
      }
      next += count;
      clearTimeout(timer);
      if (next < nodes.length) timer = setTimeout(askMore, late, 1);
    };
    const goOn = () => {
      const winner = camps.find((camp) => camp.length >= votes);
      const missing = votes - Math.max(0, ...camps.map((camp) => camp.length));
      if (!winner && open < missing && next < nodes.length) return askMore(missing - open);
      if (!winner && open) return;
      clearTimeout(timer);
      if (winner) resolve(winner);
      else reject(new MoneroError("nodes_disagree", "Too few Monero nodes gave the same answer."));
    };
    goOn();
  });
}

/** How long the last nodes may keep everyone waiting once enough have answered. */
const PATIENCE_MS = 1000;

/** What these nodes say, whether they agree or not. Fewer than `votes` answers count for nothing. */
export async function opinions<T>(nodes: MoneroNode[], votes: number, ask: (node: MoneroNode) => Promise<T>): Promise<T[]> {
  const told: T[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((done) => {
    const asked = nodes.map(async (node) => {
      told.push(await ask(node));
      if (told.length >= votes) timer ??= setTimeout(done, PATIENCE_MS);
    });
    void Promise.allSettled(asked).then(() => done());
  });
  clearTimeout(timer);
  if (told.length < votes) throw new MoneroError("nodes_disagree", "Too few Monero nodes answered.");
  return [...told];
}

const list = (value: EpeeValue | undefined) => (value === undefined ? [] : (value as EpeeValue[]));
function blob(value: EpeeValue | undefined, length?: number) {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) throw new RangeError();
  return value;
}
function binary(body: Uint8Array) {
  const answer = readEpee(body);
  if (new TextDecoder().decode(blob(answer.status)) !== "OK") throw new RangeError();
  return answer;
}
function json<T>(body: Uint8Array) {
  const answer = JSON.parse(new TextDecoder().decode(body)) as T & { status?: string };
  if (answer?.status !== "OK") throw new RangeError();
  return answer;
}
const jsonBody = (request: object) => new TextEncoder().encode(JSON.stringify(request));

/** One block as the engine reads it (engine/src/scan.rs). */
function frame(entry: EpeeObject) {
  const block = blob(entry.block);
  const transactions = list(entry.txs) as EpeeObject[];
  const parts = transactions.flatMap((tx) => {
    const bytes = blob(tx.blob);
    return [littleEndian(bytes.length, 4), bytes];
  });
  return join(littleEndian(block.length, 4), block, littleEndian(transactions.length, 4), ...parts);
}

/**
 * Blocks `from` and following, `count` of them, without signatures. That is a fifth of the bytes, but
 * leaves nothing to prove the transactions with, so two nodes have to send the same.
 */
export async function askBlocks(node: MoneroNode, from: number, count: number) {
  const body = await node("get_blocks.bin", writeEpee({ start_height: BigInt(from), prune: true, no_miner_tx: false, max_block_count: BigInt(count) }));
  return reading("unreadable blocks", () => {
    const answer = binary(body);
    const blocks = list(answer.blocks) as EpeeObject[];
    if (answer.start_height !== BigInt(from) || blocks.length < count) throw new RangeError();
    return blocks.slice(0, count).map(frame);
  });
}

export const sameFrames = (a: Uint8Array[], b: Uint8Array[]) => a.every((block, i) => sameBytes(block, b[i]!));

export interface OutputCounts {
  first: number;
  base: bigint;
  counts: Uint8Array;
}

/** How many outputs each block from `from` to `to` added. About 3 MB for the whole main network. */
export async function askDistribution(node: MoneroNode, to: number, from = 0): Promise<OutputCounts> {
  const body = await node(
    "get_output_distribution.bin",
    writeEpee({ amounts: [0n], from_height: BigInt(from), to_height: BigInt(to), cumulative: false, binary: true, compress: true }),
  );
  return reading("an unreadable output distribution", () => {
    const [found, ...more] = list(binary(body).distributions) as EpeeObject[];
    if (!found || more.length || found.amount !== 0n || typeof found.base !== "bigint" || typeof found.start_height !== "bigint" || found.start_height > BigInt(to)) throw new RangeError();
    return { first: Number(found.start_height), base: found.base, counts: blob(found.compressed_data) };
  });
}

/** Two parts as one. The later part begins with how many outputs came before, so nodes confirm the sum of the earlier. */
export function joinCounts(past: OutputCounts & { last: number }, recent: OutputCounts): OutputCounts {
  let total = past.base;
  let sum = 0;
  let at = 0;
  // The numbers are small and there are millions: plain arithmetic, added up exactly.
  for (let scale = 1; at < past.counts.length; at += 1) {
    const byte = past.counts[at]!;
    sum += (byte & 0x7f) * scale;
    scale = byte & 0x80 ? scale * 128 : 1;
    if (sum > 2 ** 40) (total += BigInt(sum)), (sum = 0);
  }
  if (recent.first !== past.last + 1 || total + BigInt(sum) !== recent.base) throw bad("an output distribution that doesn't fit the earlier part");
  return { first: past.first, base: past.base, counts: join(past.counts, recent.counts) };
}

export const sameCounts = (a: OutputCounts, b: OutputCounts) => a.first === b.first && a.base === b.base && sameBytes(a.counts, b.counts);

/** Outputs to hide a coin among. The nodes see which ones were asked for, but not which is the coin. */
export async function askOutputs(node: MoneroNode, indexes: string[]): Promise<RingMember[]> {
  const body = await node("get_outs.bin", writeEpee({ outputs: indexes.map((index) => ({ amount: 0n, index: BigInt(index) })), get_txid: false }));
  return reading("unreadable outputs", () => {
    const outputs = list(binary(body).outs) as EpeeObject[];
    if (outputs.length !== indexes.length) throw new RangeError();
    return outputs.map((output, i) => ({ index: indexes[i]!, key: hex(blob(output.key, 32)), commitment: hex(blob(output.mask, 32)), unlocked: output.unlocked === true }));
  });
}

/**
 * Whether an output is still locked counts too. A single node that calls one locked is outvoted: believed, it could swap
 * decoys, and find the real coin, which can't be swapped.
 */
export const sameOutputs = (a: RingMember[], b: RingMember[]) => a.every((output, i) => output.key === b[i]!.key && output.commitment === b[i]!.commitment && output.unlocked === b[i]!.unlocked);

/** Of a coin: not spent, spent in a block, or by a transaction still waiting for one. */
export const UNSPENT = 0;
export const SPENT_IN_BLOCK = 1;

/** Whether each of these coins was spent. The last of the three answers is 2. */
export async function askSpent(node: MoneroNode, keyImages: string[]) {
  const body = await node("is_key_image_spent", jsonBody({ key_images: keyImages }));
  return reading("an unreadable answer", () => {
    const { spent_status: found } = json<{ spent_status?: number[] }>(body);
    if (!Array.isArray(found) || found.length !== keyImages.length || !found.every((status) => [0, 1, 2].includes(status))) throw new RangeError();
    return found;
  });
}

export interface FeeRate {
  perByte: bigint;
  /** Fees are rounded up to a multiple of this, so the exact fee doesn't tell which wallet made a transaction. */
  rounding: bigint;
}

/** What the official wallet pays at its "normal" speed. */
export async function askFee(node: MoneroNode): Promise<FeeRate> {
  const body = await node("json_rpc", jsonBody({ jsonrpc: "2.0", id: "0", method: "get_fee_estimate" }));
  return reading("an unreadable fee", () => {
    const { result } = JSON.parse(new TextDecoder().decode(body)) as { result?: { status?: string; fees?: number[]; quantization_mask?: number } };
    const perByte = BigInt(result?.fees?.[1] ?? 0);
    const rounding = BigInt(result?.quantization_mask ?? 0);
    if (result?.status !== "OK" || perByte <= 0n || rounding <= 0n) throw new RangeError();
    return { perByte, rounding };
  });
}
