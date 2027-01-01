/**
 * One wallet: reads the chain, knows the coins, and prepares transactions. Sending them is up to the caller.
 *
 * Most of the work takes no key: where the chain is, which coins to use, whether they are unspent, what to hide them
 * among. So a session starts without, does all that while somebody still types, and gets the keys when they are needed.
 */
import { readAddress, type Network } from "./address.ts";
import { hex, unhex } from "./bytes.ts";
import { checkTransaction, FEE_LIMIT, type Checked, type FeeLimit } from "./check.ts";
import { chooseCoins, sumOf, surelyCovers } from "./choose.ts";
import type { Engine, RingMember, ScannedBlock, TransactionProof } from "./engine.ts";
import { MoneroError } from "./errors.ts";
import { agreed, askBlocks, askDistribution, askFee, askOutputs, askSpent, joinCounts, LATE_SMALL_MS, opinions, sameCounts, sameFrames, sameOutputs, SPENT_IN_BLOCK, UNSPENT, type Chain, type FeeRate, type MoneroNode, type MoneroTip } from "./nodes.ts";
import { addBlock, addEarly, coinsOf, dropEarly, isSpendable, REORG_BLOCKS, spendableFrom, takeBack, type Coin, type WalletState } from "./state.ts";

/** Blocks per question, about 1.7 MB in 2026. */
const BLOCKS_AT_ONCE = 100;
/** Questions under way at a time. */
const AHEAD = 3;
/** Up to this many missing blocks are simply read. That is half a day, and 6 seconds on a computer. */
export const SOON_READ = 360;
/** Nodes answer for this many outputs at once (MAX_RESTRICTED_GLOBAL_FAKE_OUTS_COUNT). */
const OUTPUTS_AT_ONCE = 5000;
/** Choosing decoys takes two or three rounds. A node that keeps saying "locked" could make it go on. */
const MOST_ROUNDS = 20;
/** Nodes asked what a fee is. The one in the middle counts. */
const FEE_OPINIONS = 3;
/** What was arranged for a payment is asked about again after this long. */
const FRESH_MS = 60_000;

/** 32 bytes each. */
export interface Keys {
  spendKey: Uint8Array;
  viewKey: Uint8Array;
}

/** What a coin's decoys follow from: a random seed, and the newest block when they were first chosen. */
export interface DecoySeed {
  seed: string;
  tip: number;
}

/**
 * Remembers decoys for longer than one session. Without it, a coin that is looked at again later gets other decoys, and nodes
 * that see both groups know which output they have in common: the coin. A seed tells which one it is, too, so keep them on
 * this device.
 */
export interface DecoyMemory {
  /** Takes seeds for coins, by their place in the chain, and returns the ones to use: where one was kept before, that one. */
  keep(fresh: Map<string, DecoySeed>): Promise<Map<string, DecoySeed>>;
}

export interface SessionOptions {
  engine: Engine;
  chain: Chain;
  network: Network;
  /** The wallet's main address. The keys have to belong to it. */
  address: string;
  state: WalletState;
  decoys?: DecoyMemory;
  /** Only for private test networks, where fees are a hundred times higher. */
  feeLimit?: FeeLimit;
}

/** What somebody says a transaction paid to this wallet. Only good for choosing: nothing is spent on their word. */
export interface Claim {
  txid: string;
  height: number;
  /** Piconero, or null when they don't know. A transaction with several coins has a claim for each. */
  amount: string | null;
  unlockBlock: number | null;
  unlockTime: number | null;
  /** The coin's own key, if they know. Then its decoys can be asked for before the wallet is opened. */
  key?: string;
}

export interface Hints {
  claims: Claim[];
  /** The proofs of these transactions. The ones that can't be had are left out. */
  proofs(txids: string[]): Promise<TransactionProof[]>;
}

export interface Balance {
  total: bigint;
  /** What can be spent in the next block. */
  spendable: bigint;
  /** The block from which on more of it can be spent, when that is known. */
  nextUnlock: number | null;
}

export interface Request {
  address: string;
  /** Piconero, or null for everything that can be spent. */
  amount: bigint | null;
  /** Key images of coins that earlier transactions may still spend. They are left alone. */
  inUse?: ReadonlySet<string>;
  /** See `Choice.mustReplace`. */
  mustReplace?: ReadonlySet<string>;
}

/** A finished, checked transaction. Save it before sending it anywhere, and never send another for the same payment. */
export interface Prepared extends Checked {
  transaction: string;
  address: string;
  keyImages: string[];
}

/** Too deep to be taken back. Asking about such a block once is enough. */
const isDeep = ({ height }: { height: number }, tip: MoneroTip) => height < tip.height - REORG_BLOCKS;

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

/** What was found out for one payment before it is signed. */
interface Arranged {
  /** Address and amount. */
  payment: string;
  /** The coins that earlier payments forbid or demand. */
  rules: string;
  coins: Coin[];
  /** Whether the coins turned out unspent. Awaited before anyone hears of the payment. */
  unspent: Promise<boolean>;
  rate: FeeRate;
  /** The newest block then, and the time. */
  tip: string;
  at: number;
}

/** The decoys of one coin: the seed decides which ones, `outputs` are the ones known so far. */
interface Choice extends DecoySeed {
  outputs: Map<string, RingMember>;
  /** Nothing is left to ask. */
  complete: boolean;
}

/** `needs` names the outputs still missing. None: this coin is done. */
interface Turn {
  choice: Choice;
  needs(outputs: RingMember[]): string[];
}
const isSeed = (value: DecoySeed | undefined): value is DecoySeed => /^[0-9a-f]{64}$/.test(String(value?.seed)) && Number.isSafeInteger(value?.tip);

const paymentOf = ({ address, amount }: Request) => `${address} ${amount}`;
const rulesOf = ({ inUse = new Set(), mustReplace = new Set() }: Request) => JSON.stringify([[...inUse].sort(), [...mustReplace].sort()]);
const claimOf = (coin: Coin) => (coin.raw ? null : coin.txid);
/** A claim as `chooseCoins` sees it. It can't be spent: there is nothing to sign with. */
const asCoin = (claim: Claim, i: number): Coin => ({ ...claim, amount: claim.amount!, raw: "", key: claim.key ?? "", keyImage: `claim ${i}`, globalIndex: "", address: 0, spentAt: null });

export class MoneroSession {
  private tip: (MoneroTip & { nodes: MoneroNode[] }) | null = null;
  /** The engine has the spend key. This one is needed to check what it signed. */
  private viewKey: Uint8Array | null = null;
  private hints: Hints = { claims: [], proofs: async () => [] };
  /** Proofs that were fetched while the keys weren't there yet. */
  private fetched = new Map<string, TransactionProof>();
  private arranged: Arranged | null = null;
  /**
   * Every coin's decoys, by the coin's place in the chain. A coin has only one group of them, whatever it is meant to pay and
   * however often that changes: nodes that were asked for two groups would know which output both have in common.
   */
  private choices = new Map<string, Choice>();
  /** Each coin among its decoys, by key image. */
  private rings = new Map<string, string>();
  /** Blocks were left out, so coins can be missing and spends unnoticed. */
  private partial = false;
  /** How many of the claims turned out wrong, or couldn't be proven. */
  missing = 0;

  private constructor(private readonly options: SessionOptions) {}

  /** A session that can look and arrange, but not read or sign until `unlock`. */
  static start(options: SessionOptions) {
    return new MoneroSession(options);
  }

  static open({ keys, lastAddress, ...options }: SessionOptions & { keys: Keys; lastAddress: number }) {
    const session = new MoneroSession(options);
    session.unlock(keys, lastAddress);
    return session;
  }

  /** `lastAddress`: the highest address of account 0 handed out so far. Overwrites `keys` once the engine has them. */
  unlock(keys: Keys, lastAddress: number) {
    const viewKey = keys.viewKey.slice();
    try {
      this.openEngine(keys, lastAddress);
      this.viewKey = viewKey;
    } finally {
      keys.spendKey.fill(0);
      keys.viewKey.fill(0);
      if (!this.viewKey) viewKey.fill(0);
    }
  }

  private openEngine(keys: Keys, lastAddress: number) {
    const { engine, address, network, state } = this.options;
    const opened = engine.open({ ...keys, lastAddress, keyImages: state.coins.map((coin) => coin.keyImage) });
    const own = readAddress(address, network);
    // The engine writes main network addresses; the keys in them are the same on every network.
    const found = readAddress(opened.address, "mainnet");
    if (!own.spend.equals(found.spend) || !own.view.equals(found.view)) {
      engine.close();
      throw new MoneroError("bad_key", "These keys belong to another wallet.");
    }
  }

  get isUnlocked() {
    return this.viewKey !== null;
  }

  get state() {
    return this.options.state;
  }

  close() {
    this.viewKey?.fill(0);
    this.viewKey = null;
    this.options.engine.close();
  }

  /** Reads all blocks up to the newest. `onProgress` gets a state worth saving every time some were read. */
  async sync(onProgress?: (state: WalletState, blocksLeft: number) => void | Promise<void>) {
    return this.readAll(await this.begin(), onProgress);
  }

  /**
   * Finds out where the chain is, and whether the transactions read early are still in it. Takes no key and reads no
   * block. `hints`: what somebody knows of this wallet's money. It is looked into when a payment needs it, or with
   * `readClaims`, so a wallet with a thousand payments is ready as fast as one with ten.
   */
  async look(hints?: Hints) {
    const { state } = this.options;
    const tip = await this.begin();
    this.partial = state.next <= tip.height;
    await this.checkEarly(tip);
    if (hints) (this.hints = hints), (this.missing = 0);
    const known = new Set(state.early.map((tx) => tx.txid));
    this.hints = { ...this.hints, claims: this.hints.claims.filter((claim) => claim.height >= state.next && claim.height <= tip.height && !known.has(claim.txid)) };
    this.tip = tip;
  }

  /**
   * Takes over transactions somebody knows of, without reading the blocks between. For a wallet that wasn't opened for
   * long this is a thousand times faster than `sync`. Each has to prove itself and its block has to be in the chain, and
   * what is in it is found with our own keys, so whoever chose them can leave out money but not make any up. `sync` finds
   * what was left out.
   *
   * Returns how many proofs were no good. One such can't stop the others from being used.
   */
  async syncAt(proofs: TransactionProof[]) {
    await this.look();
    return this.add(proofs);
  }

  private async add(proofs: TransactionProof[]) {
    const { engine, state } = this.options;
    const tip = this.synced();
    const known = new Set(state.early.map((tx) => tx.txid));
    // Lowest first: a coin has to be known before the transaction that spends it.
    const fresh = proofs.filter((proof) => proof.height >= state.next && proof.height <= tip.height && !known.has(proof.txid)).sort((a, b) => a.height - b.height || a.place - b.place);
    const real = await this.areInChain(tip, fresh);
    if (fresh.length && !this.isUnlocked) throw new MoneroError("bad_key", "The wallet isn't open.");
    let bad = 0;
    for (const [i, proof] of fresh.entries()) {
      const read = real[i] ? this.readProof(engine, proof) : null;
      if (read) addEarly(state, read, isDeep(proof, tip));
      // The transaction may be in another block by now, with another proof.
      else this.fetched.delete(proof.txid);
      if (real[i] && !read) bad += 1;
    }
    return bad;
  }

  /** How many claims nobody looked into yet. */
  get claimed() {
    return this.hints.claims.length;
  }

  /** Looks into claims: these, or up to `count` of the ones left. What is in the transactions counts, not the claim. */
  async readClaims(which: number | Set<string>) {
    const txids = which instanceof Set ? which : new Set([...new Set(this.hints.claims.map((claim) => claim.txid))].slice(0, which));
    const proofs = await this.proofs(txids);
    const before = this.state.early.length;
    await this.add(proofs);
    // Whatever came of it, they aren't asked for again.
    this.hints.claims = this.hints.claims.filter((claim) => !txids.has(claim.txid));
    this.missing += txids.size - (this.state.early.length - before);
  }

  /** Each is fetched once, however often it is asked for. */
  private async proofs(txids: Set<string>) {
    const lacking = [...txids].filter((txid) => !this.fetched.has(txid));
    for (const proof of lacking.length ? await this.hints.proofs(lacking) : []) this.fetched.set(proof.txid, proof);
    return [...txids].flatMap((txid) => this.fetched.get(txid) ?? []);
  }

  private readProof(engine: Engine, proof: TransactionProof) {
    try {
      const read = engine.proof(proof);
      return read.hash === proof.hash && read.height === proof.height && read.txid === proof.txid ? read : null;
    } catch (error) {
      if (error instanceof MoneroError && error.code !== "bad_node") throw error;
      return null;
    }
  }

  /** How many blocks were never read. Money in them isn't known, unless its proof was given to `syncAt`. */
  get unread() {
    return this.synced().height + 1 - this.state.next;
  }

  private async begin() {
    const { engine, chain } = this.options;
    const [tip, past] = await Promise.all([chain.tip(), chain.past?.()]);
    if (tip.hash === this.tip?.hash) return tip;
    const known = past && past.last < tip.height ? past : null;
    const [recent] = await agreed(tip.nodes, chain.votes, (node) => askDistribution(node, tip.height, known ? known.last + 1 : 0), sameCounts);
    engine.distribution({ ...(known ? joinCounts(known, recent!) : recent!), tip: tip.height });
    await this.returnToChain(tip);
    return tip;
  }

  private async readAll(tip: MoneroTip & { nodes: MoneroNode[] }, onProgress?: (state: WalletState, blocksLeft: number) => void | Promise<void>) {
    const { state } = this.options;
    const waiting: { from: number; blocks: Promise<ScannedBlock[]> }[] = [];
    let ask = state.next;
    while (state.next <= tip.height) {
      for (; waiting.length < AHEAD && ask <= tip.height; ask += BLOCKS_AT_ONCE) {
        const blocks = this.readBlocks(tip, ask, Math.min(BLOCKS_AT_ONCE, tip.height + 1 - ask));
        blocks.catch(() => {}); // Seen below, when its turn comes.
        waiting.push({ from: ask, blocks });
      }
      for (const block of await waiting.shift()!.blocks) addBlock(state, block);
      await onProgress?.(state, tip.height + 1 - state.next);
    }
    this.partial = false;
    this.hints.claims = [];
    this.tip = tip;
  }

  private async areInChain(tip: MoneroTip, blocks: { height: number; hash: string }[]) {
    if (!blocks.length) return [];
    const answers = await this.options.chain.inChain(blocks.map(({ height, hash }) => ({ height, hash })));
    return blocks.map((block, i) => block.height <= tip.height && answers[i] === true && (block.height !== tip.height || block.hash === tip.hash));
  }

  /** Forgets transactions read early whose block is no longer in the chain. Deep enough ones aren't asked about again. */
  private async checkEarly(tip: MoneroTip) {
    const { state } = this.options;
    const open = state.early.filter((tx) => !tx.final);
    const real = await this.areInChain(tip, open);
    for (const [i, tx] of open.entries()) {
      if (!real[i]) dropEarly(state, tx), this.forgetOutputs();
      else tx.final = isDeep(tx, tip);
    }
  }

  /** Takes back blocks that are no longer in the chain. */
  private async returnToChain(tip: MoneroTip) {
    const { chain, state } = this.options;
    if (state.next > tip.height + 1) takeBack(state, tip.height + 1);
    while (state.hashes.length) {
      const height = state.next - 1;
      const hash = height === tip.height ? tip.hash : await chain.hash(height);
      if (hash === state.hashes.at(-1)) return;
      takeBack(state, height);
      this.forgetOutputs();
    }
  }

  /** The chain switched branches, so other outputs may be in those places. The seeds stay, and with them most decoys. */
  private forgetOutputs() {
    this.rings.clear();
    for (const choice of this.choices.values()) (choice.complete = false), choice.outputs.clear();
  }

  /** One batch of blocks: two nodes send the same, each block names the one before, and several nodes agree on the last. */
  private async readBlocks(tip: MoneroTip & { nodes: MoneroNode[] }, from: number, count: number): Promise<ScannedBlock[]> {
    const { engine, chain } = this.options;
    const last = from + count - 1;
    // Other nodes first each time, so that none has to send everything.
    const turn = Math.floor(from / BLOCKS_AT_ONCE) % tip.nodes.length;
    const nodes = [...tip.nodes.slice(turn), ...tip.nodes.slice(0, turn)];
    const [hash, [frames]] = await Promise.all([
      last === tip.height ? tip.hash : chain.hash(last),
      agreed(nodes, chain.votes, (node) => askBlocks(node, from, count), sameFrames),
    ]);
    const blocks = frames!.map((frame) => engine.scan(frame));
    const linked = blocks.every((block, i) => block.height === from + i && (!i || block.prev === blocks[i - 1]!.hash));
    if (!linked || blocks.at(-1)?.hash !== hash) throw new MoneroError("chain_moved", "The Monero nodes sent blocks of another chain.");
    return blocks;
  }

  private synced() {
    if (!this.tip) throw new MoneroError("chain_moved", "The chain wasn't read yet.");
    return this.tip;
  }

  balance(inUse: ReadonlySet<string> = new Set()): Balance {
    const tip = this.synced();
    const coins = coinsOf(this.state).filter((coin) => !inUse.has(coin.keyImage));
    const locked = coins.filter((coin) => !isSpendable(coin, tip)).flatMap((coin) => spendableFrom(coin, tip) ?? []);
    return { total: sumOf(coins), spendable: sumOf(coins.filter((coin) => isSpendable(coin, tip))), nextUnlock: locked.length ? Math.min(...locked) : null };
  }

  /**
   * Everything a payment needs before it is signed: coins, chosen and seen unspent, and decoys. Nothing is decided by it.
   * Returns false when that takes the keys, because a coin has to be looked into first.
   */
  async arrange(request: Request): Promise<boolean> {
    for (;;) {
      const arranged = await this.arrangeOnce(request);
      if (!arranged) return false;
      if (!(await arranged.unspent)) continue;
      arranged.at = Date.now();
      return true;
    }
  }

  /** The same, but whether the coins are unspent may still be on its way. Null when it takes the keys. */
  private async arrangeOnce(request: Request): Promise<Arranged | null> {
    const { address, mustReplace } = request;
    const tip = this.synced();
    readAddress(address, this.options.network);
    const rate = await this.fee(tip);
    const payment = paymentOf(request);
    const rules = rulesOf(request);
    const before = this.arranged?.payment === payment ? this.arranged : null;
    this.arranged = null;
    const coins = (before && this.stillGood(before.coins, tip, rate, request)) ?? (await this.pick(tip, rate, request));
    if (!coins) return null;
    const unspent = this.areUnspent(tip, coins, mustReplace);
    unspent.catch(() => {}); // Whoever waits for it sees why.
    await this.hide(tip, coins);
    this.arranged = { payment, rules, coins, unspent, rate, tip: tip.hash, at: 0 };
    return this.arranged;
  }

  private spendable(tip: MoneroTip, coins: Coin[], inUse?: ReadonlySet<string>) {
    return coins.filter((coin) => isSpendable(coin, tip) && !inUse?.has(coin.keyImage));
  }

  /** The coins arranged earlier for the same payment, if they still do. "Everything" is always counted anew. */
  private stillGood(coins: Coin[], tip: MoneroTip, rate: FeeRate, { amount, inUse, mustReplace }: Request) {
    if (amount === null) return null;
    const there = this.spendable(tip, coinsOf(this.state), inUse).filter((coin) => coins.some((old) => old.keyImage === coin.keyImage));
    try {
      const chosen = there.length === coins.length ? chooseCoins(there, { amount, rate, mustReplace }) : [];
      return chosen.length === coins.length ? chosen : null;
    } catch {
      return null;
    }
  }

  /** Chooses coins, claimed ones included. Those are looked into first, and it chooses again from what is true. */
  private async pick(tip: MoneroTip & { nodes: MoneroNode[] }, rate: FeeRate, request: Request): Promise<Coin[] | null> {
    const { amount, inUse, mustReplace } = request;
    // One that doesn't say what it holds may be our own change; and any may hide the coin that has to be spent again.
    const unclear = this.hints.claims.filter((claim) => claim.amount === null || mustReplace?.size);
    if (!(await this.lookInto(unclear.map((claim) => claim.txid)))) return null;
    // Half a day that nobody looked into: money in it would be missed without a word.
    const soonRead = () => this.unread > 0 && this.unread <= SOON_READ;
    if (amount === null && soonRead() && !(await this.readRest(tip))) return null;
    for (;;) {
      const coins = this.spendable(tip, [...coinsOf(this.state), ...this.hints.claims.map(asCoin)], inUse);
      let chosen: Coin[];
      try {
        chosen = chooseCoins(coins, { amount, rate, mustReplace });
      } catch (error) {
        if (!(error instanceof MoneroError) || error.code !== "not_enough" || !soonRead()) throw error;
        if (!(await this.readRest(tip))) return null;
        continue;
      }
      // All known coins together are hardly enough. Before the engine says they aren't, see whether there are more.
      if (amount !== null && !surelyCovers(chosen, amount, rate) && soonRead()) {
        if (!(await this.readRest(tip))) return null;
        continue;
      }
      const claims = chosen.flatMap((coin) => claimOf(coin) ?? []);
      if (!claims.length) return chosen;
      if (!(await this.lookInto(claims))) {
        await this.askAhead(tip, chosen).catch(() => {}); // It only saves time.
        return null;
      }
    }
  }

  /**
   * Asks for the decoys of claimed coins while the keys aren't there. They depend on the seed and on the coin's place, so the
   * real coin has the same ones later.
   */
  private async askAhead(tip: MoneroTip & { nodes: MoneroNode[] }, coins: Coin[]) {
    const { engine } = this.options;
    const places = coins.flatMap(({ raw, key, txid, height, globalIndex }) => {
      const proof = this.fetched.get(txid);
      if (raw) return { index: globalIndex, height };
      return key && proof ? { index: engine.place(proof, key), height } : [];
    });
    const choices = await this.choicesFor(tip, places);
    const open = places.map(({ index, height }, i): Turn => {
      const choice = choices[i]!;
      return { choice, needs: (outputs) => {
        const answer = engine.ringNeeds({ index, height, tip: choice.tip, seed: choice.seed, outputs });
        return "need" in answer ? answer.need : [];
      } };
    });
    await this.chooseDecoys(tip, open.filter(({ choice }) => !choice.complete));
  }

  /** What decides on the decoys of these coins. Kept before any node is asked, so whatever happens then, it stays. */
  private async choicesFor(tip: MoneroTip, coins: { index: string; height: number }[]): Promise<Choice[]> {
    const fresh = new Map(coins.filter(({ index }) => !this.choices.has(index)).map(({ index }) => [index, { seed: hex(random(32)), tip: tip.height }]));
    const kept = fresh.size ? await this.options.decoys?.keep(fresh).catch(() => null) : null;
    return coins.map(({ index, height }) => {
      const found = kept?.get(index);
      // Made for a coin that was in this place on another branch of the chain: of no use for this one.
      const usable = isSeed(found) && found.tip >= height ? found : fresh.get(index);
      const choice = this.choices.get(index) ?? { seed: usable!.seed, tip: usable!.tip, outputs: new Map(), complete: false };
      this.choices.set(index, choice);
      // These nodes are a block or two behind the ones that were asked back then.
      if (choice.tip > tip.height) throw new MoneroError("chain_moved", "The Monero nodes are behind.");
      return choice;
    });
  }

  /** False when the keys aren't there. Their proofs are fetched all the same, so they are there when the keys come. */
  private async lookInto(txids: string[]) {
    if (!txids.length) return true;
    if (this.isUnlocked) await this.readClaims(new Set(txids));
    else await this.proofs(new Set(txids));
    return this.isUnlocked;
  }

  private async readRest(tip: MoneroTip & { nodes: MoneroNode[] }) {
    if (!this.isUnlocked) return false;
    await this.readAll(tip);
    return true;
  }

  /** Whether `prepare` can sign this at once, without asking anyone. */
  isArranged(request: Request) {
    const ready = this.arranged;
    return ready !== null && ready.payment === paymentOf(request) && ready.rules === rulesOf(request) && ready.tip === this.tip?.hash && Date.now() - ready.at < FRESH_MS;
  }

  /** Builds, signs and checks a transaction. Nothing is sent. */
  async prepare(request: Request): Promise<Prepared> {
    for (;;) {
      const arranged = this.isArranged(request) ? this.arranged : await this.arrangeOnce(request);
      if (!arranged) throw new MoneroError("bad_key", "The wallet isn't open.");
      // Good for one payment. The next one looks at its coins again, even if it is the same.
      arranged.at = 0;
      const prepared = this.sign(request, arranged);
      // Nodes were asked meanwhile. With a spent coin among them this payment never existed.
      if (await arranged.unspent) return prepared;
    }
  }

  private sign({ address, amount }: Request, { coins, rate }: Arranged): Prepared {
    const { engine, network, feeLimit } = this.options;
    const { viewKey } = this;
    if (!viewKey) throw new MoneroError("bad_key", "The wallet isn't open.");
    const signed = engine.sign({ rings: coins.map((coin) => this.rings.get(coin.keyImage)!), network, address, amount: amount?.toString() ?? null, feePerByte: rate.perByte.toString(), feeRounding: rate.rounding.toString(), seed: hex(random(64)) });
    const wanted = { network, address, amount, coins, ownAddress: this.options.address, viewKey, feeLimit };
    const checked = checkTransaction(unhex(signed.transaction), signed.transactionKey, wanted);
    if (checked.id !== signed.txid || checked.amount.toString() !== signed.amount || checked.fee.toString() !== signed.fee) {
      throw new MoneroError("check_failed", "The engine describes another transaction than it made. Nothing was sent.");
    }
    return { ...checked, transaction: signed.transaction, address, keyImages: coins.map((coin) => coin.keyImage) };
  }

  private async fee(tip: { nodes: MoneroNode[] }): Promise<FeeRate> {
    const { votes } = this.options.chain;
    const rates = await opinions(tip.nodes.slice(0, Math.max(FEE_OPINIONS, votes)), votes, askFee);
    rates.sort((a, b) => (a.perByte < b.perByte ? -1 : a.perByte > b.perByte ? 1 : 0));
    // Of two, the lower one: too low a fee is refused by the network, too high a one is lost.
    const rate = rates[(rates.length - 1) >> 1]!;
    const { perByte } = this.options.feeLimit ?? FEE_LIMIT;
    if (rate.perByte > perByte || rate.rounding > perByte) throw new MoneroError("fee_too_high", "The Monero nodes ask for an unusually high fee.");
    return rate;
  }

  /**
   * Whether these coins can still be spent. One node that says otherwise is enough to stop. But after `syncAt` old spends
   * are to be expected: then coins that several nodes name as spent in a block are marked, and it's time to choose again.
   */
  private async areUnspent(tip: MoneroTip & { nodes: MoneroNode[] }, coins: Coin[], mustReplace?: ReadonlySet<string>) {
    const statuses = await this.spentStatuses(tip, coins);
    if (statuses.flat().every((status) => status === UNSPENT)) return true;
    const spent = this.spentInBlock(statuses, coins);
    const explained = coins.every((coin, i) => spent.includes(coin) || statuses.every((answer) => answer[i] === UNSPENT));
    // A coin of an earlier payment that is gone means that payment, or another for it, went through. That isn't ours to guess.
    if (!this.partial || !explained || spent.some((coin) => mustReplace?.has(coin.keyImage))) throw new MoneroError("already_spent", "One of these coins was already spent.");

    // This wallet was used elsewhere. Asking about each coin only when it is chosen could take a hundred rounds.
    const others = coinsOf(this.state).filter((coin) => !coins.includes(coin));
    const more = others.length ? this.spentInBlock(await this.spentStatuses(tip, others), others) : [];
    for (const coin of [...spent, ...more]) coin.spentAt = tip.height;
    return false;
  }

  /** The coins that several nodes name as spent in a block. */
  private spentInBlock(statuses: number[][], coins: Coin[]) {
    return coins.filter((_, i) => statuses.filter((answer) => answer[i] === SPENT_IN_BLOCK).length >= this.options.chain.votes);
  }

  private async spentStatuses(tip: { nodes: MoneroNode[] }, coins: Coin[]) {
    const images = coins.map((coin) => coin.keyImage);
    const { votes } = this.options.chain;
    return opinions(tip.nodes.slice(0, votes + 1), votes, (node) => askSpent(node, images));
  }

  /** Gives every coin without a ring its decoys. */
  private async hide(tip: MoneroTip & { nodes: MoneroNode[] }, coins: Coin[]) {
    const { rings, options: { engine } } = this;
    const bare = coins.filter((coin) => !rings.has(coin.keyImage));
    const choices = await this.choicesFor(tip, bare.map(({ globalIndex, height }) => ({ index: globalIndex, height })));
    const open = bare.map((coin, i): Turn => {
      const choice = choices[i]!;
      return { choice, needs: (outputs) => {
        const answer = engine.ring({ coin: coin.raw, height: coin.height, tip: choice.tip, seed: choice.seed, outputs });
        if ("need" in answer) return answer.need;
        rings.set(coin.keyImage, answer.ring);
        return [];
      } };
    });
    await this.chooseDecoys(tip, open);
  }

  /** Asks for outputs until every choice has what it needs. All coins' questions go out together and sorted, so they don't tell which belongs to which. */
  private async chooseDecoys(tip: { nodes: MoneroNode[] }, open: Turn[]) {
    for (let round = 0; open.length; round += 1) {
      if (round === MOST_ROUNDS) throw new MoneroError("bad_node", "The Monero nodes don't give enough outputs to hide the coins.");
      const wanting: { outputs: Choice["outputs"]; need: string[] }[] = [];
      for (const turn of [...open]) {
        const { outputs } = turn.choice;
        const need = turn.needs([...outputs.values()]).filter((index) => !outputs.has(index));
        if (need.length) wanting.push({ outputs, need });
        else (turn.choice.complete = true), open.splice(open.indexOf(turn), 1);
      }
      const found = new Map((await this.outputs(tip, [...new Set(wanting.flatMap(({ need }) => need))])).map((output) => [output.index, output]));
      for (const { outputs, need } of wanting) for (const index of need) outputs.set(index, found.get(index)!);
    }
  }

  private async outputs(tip: { nodes: MoneroNode[] }, indexes: string[]) {
    const sorted = indexes.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    const out: RingMember[] = [];
    for (let at = 0; at < sorted.length; at += OUTPUTS_AT_ONCE) {
      const part = sorted.slice(at, at + OUTPUTS_AT_ONCE);
      const answers = await agreed(tip.nodes, this.options.chain.votes, (node) => askOutputs(node, part), sameOutputs, LATE_SMALL_MS);
      out.push(...answers[0]!);
    }
    return out;
  }
}
