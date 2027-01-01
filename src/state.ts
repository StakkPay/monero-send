/**
 * What is known about a wallet's coins, as of one block. It holds no keys, so it can be saved anywhere; whoever reads it
 * can see the wallet's balance and which coins on the chain are its own.
 */
import { isHex } from "./bytes.ts";
import type { FoundCoin, ProvenTransaction, ScannedBlock } from "./engine.ts";
import { MoneroError } from "./errors.ts";
import type { MoneroTip } from "./nodes.ts";

/** Blocks that can still be taken back. The longest switch to another branch so far was 18 blocks. */
export const REORG_BLOCKS = 100;
/** Confirmations before an output can be spent: CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE. */
export const LOCK_BLOCKS = 10;
/** Miners' clocks may be off by two hours, so a lock until a certain time is held that much longer. */
const CLOCK_SLACK = 2 * 60 * 60;

export interface Coin {
  /** Everything needed to spend it but the key, as the engine wrote it. */
  raw: string;
  key: string;
  keyImage: string;
  txid: string;
  globalIndex: string;
  amount: string;
  /** Which address of the wallet was paid; 0 is the main one. */
  address: number;
  height: number;
  unlockBlock: number | null;
  unlockTime: number | null;
  /** The block that spent it. */
  spentAt: number | null;
}

export interface EarlyTransaction {
  height: number;
  /** Its block. */
  hash: string;
  txid: string;
  /** The block was seen in the chain when it was too deep to be taken back. */
  final: boolean;
  /** The start of the key images it spends. A coin can turn up after the transaction that spent it. */
  spends: string[];
}

export interface WalletState {
  version: 1;
  /** The first block that can hold a payment to this wallet. */
  from: number;
  /** The first block not read yet. */
  next: number;
  /** Hashes of the last blocks read, oldest first. */
  hashes: string[];
  /** Transactions read before their block's turn, because somebody knew of them. Lowest first. */
  early: EarlyTransaction[];
  coins: Coin[];
  /** The start of the output keys of coins spent long ago. See `coinsOf`. */
  gone: string[];
}

export const newState = (from: number): WalletState => ({ version: 1, from: Math.max(1, from), next: Math.max(1, from), hashes: [], early: [], coins: [], gone: [] });

/** Enough of an output key or a key image to tell it from all others. */
const goneKey = (key: string) => key.slice(0, 16);
const imageStart = goneKey;

/** Adds the next block. Throws `chain_moved` when it doesn't follow the last one. */
export function addBlock(state: WalletState, block: ScannedBlock) {
  const last = state.hashes.at(-1);
  if (block.height !== state.next || (last && block.prev !== last)) throw new MoneroError("chain_moved", "The chain switched to another branch.");
  take(state, block, (coin) => coin.height === block.height);
  // A node may have said that a coin was spent by now. All blocks up to here were read, so they know better.
  for (const coin of state.coins) if (coin.spentAt === block.height && !block.spent.includes(coin.keyImage)) coin.spentAt = null;
  state.early = state.early.filter((early) => early.height > block.height);
  if (block.coins.length) spendEarly(state);
  state.next += 1;
  state.hashes = [...state.hashes, block.hash].slice(-REORG_BLOCKS);
  forgetSpent(state);
}

/** Adds one transaction before its block's turn. Blocks stay unread, so there can be more money than this shows. `final`: its block was just seen, too deep to be taken back. */
export function addEarly(state: WalletState, block: ProvenTransaction, final = false) {
  const { txid } = block;
  if (block.height < state.next) return;
  take(state, block, (coin) => coin.txid === txid);
  const others = state.early.filter((early) => early.txid !== txid);
  state.early = [...others, { height: block.height, hash: block.hash, txid, final, spends: block.inputs.map(imageStart) }].sort((a, b) => a.height - b.height);
  spendEarly(state);
}

/** Marks coins that were found only after a transaction that spends them. */
function spendEarly(state: WalletState) {
  const spends = new Map(state.early.flatMap((early) => early.spends.map((image) => [image, early.height] as const)));
  for (const coin of state.coins) coin.spentAt ??= spends.get(imageStart(coin.keyImage)) ?? null;
}

/** Forgets a transaction read early whose block is no longer in the chain. */
export function dropEarly(state: WalletState, { txid, height }: EarlyTransaction) {
  state.early = state.early.filter((early) => early.txid !== txid);
  state.coins = state.coins.filter((coin) => coin.txid !== txid);
  for (const coin of state.coins) if (coin.spentAt === height) coin.spentAt = null;
}

/** Notes what was found and spent. `again`: coins that this may bring a second time, first early and then in turn. */
function take(state: WalletState, block: ScannedBlock, again: (coin: Coin) => boolean) {
  const before = new Map(state.coins.filter(again).map((coin) => [coin.raw, coin.spentAt]));
  state.coins = state.coins.filter((coin) => !again(coin));
  // Change of nothing is an output too, but no money.
  for (const found of block.coins) if (found.amount !== "0") state.coins.push({ ...coinOf(found, block.height), spentAt: before.get(found.raw) ?? null });
  for (const image of block.spent) {
    for (const coin of state.coins) if (coin.keyImage === image) coin.spentAt = block.height;
  }
}

function coinOf({ output: _, ...found }: FoundCoin, height: number): Coin {
  // A sender can write any 64-bit number. Past what JavaScript counts exactly the state couldn't be saved, and all of it is "never".
  const unlockTime = found.unlockTime == null ? null : Math.min(found.unlockTime, Number.MAX_SAFE_INTEGER);
  return { ...found, unlockBlock: found.unlockBlock ?? null, unlockTime, height, spentAt: null };
}

/** Coins whose spending can't be taken back any more are kept only as a short note. */
function forgetSpent(state: WalletState) {
  const settled = (coin: Coin) => coin.spentAt !== null && coin.spentAt < state.next - REORG_BLOCKS;
  if (!state.coins.some(settled)) return;
  state.gone = [...new Set([...state.gone, ...state.coins.filter(settled).map((coin) => goneKey(coin.key))])];
  state.coins = state.coins.filter((coin) => !settled(coin));
}

/** Takes back every block from `height` on: coins found there are gone, coins spent there are ours again. */
export function takeBack(state: WalletState, height: number) {
  if (height <= state.next - state.hashes.length) {
    // Deeper than anything remembered. Reading everything again is slow, but right.
    Object.assign(state, newState(state.from));
    return;
  }
  state.hashes = state.hashes.slice(0, height - state.next || undefined);
  state.next = height;
  state.early = [];
  state.coins = state.coins.filter((coin) => coin.height < height);
  for (const coin of state.coins) if (coin.spentAt !== null && coin.spentAt >= height) coin.spentAt = null;
}

/**
 * The coins that are really there. A sender can make two outputs with the same key; the network lets only one of them
 * ever be spent. Counting both would show money that doesn't exist, so like the official wallet this counts the larger.
 */
export function coinsOf(state: WalletState) {
  const gone = new Set(state.gone);
  const byKey = new Map<string, Coin>();
  const spent = new Set(state.coins.filter((coin) => coin.spentAt !== null).map((coin) => coin.key));
  for (const coin of state.coins) {
    if (spent.has(coin.key) || gone.has(goneKey(coin.key))) continue;
    const other = byKey.get(coin.key);
    if (!other || BigInt(coin.amount) > BigInt(other.amount)) byKey.set(coin.key, coin);
  }
  return [...byKey.values()];
}

/** The first block in which a coin could be spent, or null when that depends on the time instead. */
export function spendableFrom(coin: Coin, tip: MoneroTip) {
  if (coin.unlockTime !== null && coin.unlockTime + CLOCK_SLACK > tip.time) return null;
  return Math.max(coin.height + LOCK_BLOCKS, coin.unlockBlock ?? 0);
}

/** Whether the next block may spend it. */
export function isSpendable(coin: Coin, tip: MoneroTip) {
  const from = spendableFrom(coin, tip);
  return from !== null && from <= tip.height + 1;
}

const isHeight = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isHeightOrNull = (value: unknown) => value === null || isHeight(value);
const isAmount = (value: unknown) => typeof value === "string" && /^\d{1,20}$/.test(value);

function isCoin(coin: Coin) {
  return (
    typeof coin === "object" && coin !== null &&
    isHex(coin.key, 32) && isHex(coin.keyImage, 32) && isHex(coin.txid, 32) && isHex(coin.raw, coin.raw?.length / 2) &&
    isAmount(coin.globalIndex) && isAmount(coin.amount) &&
    [coin.address, coin.height].every(isHeight) && [coin.unlockBlock, coin.unlockTime, coin.spentAt].every(isHeightOrNull)
  );
}

/** Reads a saved state. Throws `bad_state` rather than show a wrong balance; starting anew loses nothing but time. */
export function readState(text: string): WalletState {
  try {
    const state = JSON.parse(text) as WalletState;
    const early = new Set(state.early.map((tx) => tx.txid));
    const sound =
      state.version === 1 && isHeight(state.from) && isHeight(state.next) && state.from >= 1 && state.next >= state.from + state.hashes.length &&
      state.hashes.length <= REORG_BLOCKS && state.hashes.every((hash) => isHex(hash, 32)) &&
      state.early.every((tx) => isHeight(tx.height) && tx.height >= state.next && isHex(tx.hash, 32) && isHex(tx.txid, 32) && typeof tx.final === "boolean" && Array.isArray(tx.spends) && tx.spends.every((image) => isHex(image, 8))) &&
      state.gone.every((key) => isHex(key, 8)) && state.coins.every((coin) => isCoin(coin) && (coin.height < state.next || early.has(coin.txid)));
    if (sound) return state;
  } catch {
    // Told below.
  }
  throw new MoneroError("bad_state", "The saved Monero state can't be read.");
}
