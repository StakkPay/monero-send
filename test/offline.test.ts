/** What can be tested without a network: reading, choosing, and above all that the last check lets nothing wrong through. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { readAddress } from "../src/address.ts";
import { hex, Reader, unhex, varint } from "../src/bytes.ts";
import { checkTransaction, type Wanted } from "../src/check.ts";
import { chooseCoins, MOST_COINS, sumOf } from "../src/choose.ts";
import { hashToScalar, outputSecrets, readPoint, scalarBytes, sharedPoint } from "../src/curve.ts";
import type { ScannedBlock } from "../src/engine.ts";
import { readEpee, writeEpee } from "../src/epee.ts";
import { MoneroError } from "../src/errors.ts";
import { agreed, type MoneroNode } from "../src/nodes.ts";
import { addBlock, addEarly, coinsOf, dropEarly, isSpendable, newState, readState, REORG_BLOCKS, takeBack, type Coin, type WalletState } from "../src/state.ts";
import { HIGH_FEES } from "./helpers.ts";
import { encodeAddress, testKeys } from "./network.ts";

const throwsCode = (work: () => unknown, code: string) => assert.throws(work, (error: { code?: string }) => (assert.equal(error.code, code), true));

// ---- Monero's own test vectors: tests/crypto/tests.txt

const vectors = readFileSync(new URL("../engine/tests/monero-v0.18.5.5.txt", import.meta.url), "utf8").split("\n").map((line) => line.split(" "));
const of = (kind: string) => vectors.filter((words) => words[0] === kind);

void test("the checker's mathematics agrees with Monero's", () => {
  for (const [, data, scalar] of of("hash_to_scalar")) assert.equal(hex(scalarBytes(hashToScalar(unhex(data === "x" ? "" : data!)))), scalar);
  for (const [, key, secret, sound, shared] of of("generate_key_derivation")) {
    if (sound === "true") assert.equal(hex(ed25519.Point.fromHex(key!).multiply(ed25519.Point.Fn.fromBytes(unhex(secret!))).multiply(8n).toBytes()), shared);
    else assert.throws(() => readPoint(unhex(key!)));
  }
  for (const [, shared, place, tag] of of("derive_view_tag")) assert.equal(outputSecrets(unhex(shared!), Number(place)).viewTag, Number.parseInt(tag!, 16));
  for (const [, shared, place, base, sound, key] of of("derive_public_key")) {
    if (sound === "true") assert.equal(hex(ed25519.Point.BASE.multiply(outputSecrets(unhex(shared!), Number(place)).scalar).add(ed25519.Point.fromHex(base!)).toBytes()), key);
  }
});

// ---- Addresses

void test("addresses", () => {
  const { address, spendKey, viewKey } = testKeys("somebody");
  const point = (secret: string) => ed25519.Point.BASE.multiply(hashToScalar(unhex(secret))).toBytes();
  const [spend, view] = [point(spendKey), point(viewKey)];
  const id = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const kinds = { mainnet: [18, 19, 42], testnet: [53, 54, 63], stagenet: [24, 25, 36] } as const;
  for (const [network, [standard, integrated, sub]] of Object.entries(kinds) as [keyof typeof kinds, readonly number[]][]) {
    for (const other of Object.keys(kinds) as (keyof typeof kinds)[]) {
      for (const [prefix, kind, more] of [[standard, "standard", []], [integrated, "integrated", [id]], [sub, "subaddress", []]] as const) {
        const text = encodeAddress(prefix!, spend, view, ...more);
        if (other !== network) throwsCode(() => readAddress(text, other), "wrong_network");
        else {
          const read = readAddress(text, network);
          assert.equal(read.kind, kind);
          assert.deepEqual([hex(read.spend.toBytes()), hex(read.view.toBytes()), read.paymentId && hex(read.paymentId)], [hex(spend), hex(view), kind === "integrated" ? hex(id) : null]);
        }
      }
    }
  }
  // From the Monero project's own donation page and documentation.
  assert.equal(readAddress("888tNkZrPN6JsEgekjMnABU4TBzc2Dt29EPAvkRxbANsAnjyPbb3iQ1YBRk1UXcdRsiKc9dhwMVgN5S9cQUiyoogDavup3H", "mainnet").kind, "subaddress");

  const bad = ["", " ", address.slice(1), address.slice(0, -1), `${address}1`, ` ${address}`, address.replace(/.$/, "0"), "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "0x52908400098527886E0F7030069857D2E4169EE7", "z".repeat(95), "1".repeat(95), encodeAddress(18, spend), encodeAddress(18, spend, view, id), encodeAddress(19, spend, view), encodeAddress(99, spend, view)];
  // Keys nobody can have: not a point, the identity, and a point of small order, alone and added to a good one.
  const identity = Uint8Array.from([1, ...new Array<number>(31).fill(0)]);
  const small = unhex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05");
  const mixed = ed25519.Point.fromBytes(spend).add(ed25519.Point.fromBytes(small)).toBytes();
  for (const key of [new Uint8Array(32).fill(2), identity, small, mixed, new Uint8Array(32).fill(255)]) bad.push(encodeAddress(18, key, view), encodeAddress(42, spend, key));
  for (const text of bad) throwsCode(() => readAddress(text, "mainnet"), "bad_address");
  // Any single wrong letter is noticed.
  for (let at = 0; at < address.length; at += 1) {
    const text = address.slice(0, at) + (address[at] === "a" ? "b" : "a") + address.slice(at + 1);
    assert.throws(() => readAddress(text, "mainnet"));
  }
});

// ---- The finished transaction. transactions.json holds real ones the official node took (made by record.ts).

interface Recorded {
  what: string;
  transaction: string;
  transactionKey: string;
  wanted: Omit<Wanted, "amount" | "viewKey"> & { viewKey: string; amount: string | null };
  other: string;
}
const recorded = JSON.parse(readFileSync(new URL("transactions.json", import.meta.url), "utf8")) as Recorded[];
const wantedOf = (row: Recorded): Wanted => ({ ...row.wanted, viewKey: unhex(row.wanted.viewKey), amount: row.wanted.amount === null ? null : BigInt(row.wanted.amount), feeLimit: HIGH_FEES });

void test("good transactions pass, and every other wish is refused", () => {
  assert.deepEqual(recorded.map((row) => row.what), ["main", "sub", "integrated", "own", "all", "many"]);
  for (const row of recorded) {
    const bytes = unhex(row.transaction);
    const wanted = wantedOf(row);
    const checked = checkTransaction(bytes, row.transactionKey, wanted);
    const total = wanted.coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
    assert.equal(checked.amount + checked.fee + checked.change, total);
    if (wanted.amount !== null) assert.equal(checked.amount, wanted.amount);

    const [coin, ...rest] = wanted.coins;
    const stranger = testKeys("stranger");
    const wrong: Record<string, Partial<Wanted>> = {
      "another recipient": { address: row.other },
      "a piconero more": { amount: checked.amount + 1n },
      "a piconero less": { amount: checked.amount - 1n },
      "change of a stranger": { ownAddress: stranger.address },
      "a stranger's change and view key": { ownAddress: stranger.address, viewKey: unhex(stranger.viewKey) },
      "a coin with another key image": { coins: [{ ...coin!, keyImage: "00".repeat(32) }, ...rest] },
      "a coin somewhere else": { coins: [{ ...coin!, globalIndex: "999999999" }, ...rest] },
      "a coin worth more": { coins: [{ ...coin!, amount: (BigInt(coin!.amount) + 1n).toString() }, ...rest] },
      "a coin that wasn't spent": { coins: [...wanted.coins, { ...coin!, keyImage: "11".repeat(32) }] },
      "a coin left out": { coins: rest },
      "a coin named twice": { coins: [...wanted.coins, coin!] },
      "a low limit per byte": { feeLimit: { ...HIGH_FEES, perByte: 100n } },
      "a low limit in all": { feeLimit: { ...HIGH_FEES, total: checked.fee - 1n } },
      "the main network's limits": { feeLimit: undefined },
    };
    if (wanted.amount !== null && checked.change > 0n) wrong["everything"] = { amount: null };
    for (const [what, change] of Object.entries(wrong)) assert.throws(() => checkTransaction(bytes, row.transactionKey, { ...wanted, ...change }), { code: "check_failed" }, `${row.what}: ${what}`);
    assert.throws(() => checkTransaction(bytes, stranger.spendKey, wanted), { code: "check_failed" });
  }
});

/** Where the signatures and the range proof are: only the engine and the network can tell whether those are right. */
function proofs(bytes: Uint8Array, inputs: number): [from: number, until: number] {
  const until = bytes.length - inputs * 32;
  return [until - inputs * 18 * 32 - 7 * 64 - 2 - 6 * 32, until];
}

void test("no changed byte outside the proofs goes unnoticed, and in them it changes the id", () => {
  for (const row of recorded.slice(0, 5)) {
    const good = unhex(row.transaction);
    const wanted = wantedOf(row);
    const { id } = checkTransaction(good, row.transactionKey, wanted);
    const [from, until] = proofs(good, wanted.coins.length);
    // Every byte outside the proofs; inside them the same thing is computed for each, so a sample does.
    for (let at = 0; at < good.length; at += at >= from && at < until ? 31 : 1) {
      const bytes = good.slice();
      bytes[at]! ^= 1 << at % 8;
      if (at < from || at >= until) {
        let ring = false;
        try {
          ring = checkTransaction(bytes, row.transactionKey, wanted).id !== id;
        } catch (error) {
          assert.equal((error as { code: string }).code, "check_failed");
          continue;
        }
        // The one thing it can't judge: which outputs the coin is hidden among, as long as the coin is one of them.
        assert.ok(ring && at < 5 + wanted.coins.length * 110, `byte ${at}`);
      } else {
        try {
          assert.notEqual(checkTransaction(bytes, row.transactionKey, wanted).id, id);
        } catch (error) {
          assert.equal((error as { code: string }).code, "check_failed");
        }
      }
    }
    for (const bytes of [good.slice(0, -1), Uint8Array.from([...good, 0]), new Uint8Array(), good.slice(1)]) throwsCode(() => checkTransaction(bytes, row.transactionKey, wanted), "check_failed");
  }
});

// ---- Choosing coins

const coin = (amount: bigint, more: Partial<Coin> = {}): Coin => {
  const key = hex(scalarBytes(hashToScalar(varint(amount), new TextEncoder().encode(JSON.stringify(more)), varint(counter++))));
  return { raw: "", key, keyImage: key, txid: key, globalIndex: "1", amount: amount.toString(), address: 0, height: 1, unlockBlock: null, unlockTime: null, spentAt: null, ...more };
};
let counter = 0;
const rate = { perByte: 80_000n, rounding: 10_000n };

void test("which coins are chosen", () => {
  const XMR = 10n ** 12n;
  const coins = [1n, 5n, 3n, 2n].map((amount) => coin(amount * XMR));
  const amounts = (choice: Coin[]) => choice.map((row) => BigInt(row.amount) / XMR);
  assert.deepEqual(amounts(chooseCoins(coins, { amount: 2n * XMR - XMR / 100n, rate })), [2n]);
  assert.deepEqual(amounts(chooseCoins(coins, { amount: 2n * XMR, rate })), [3n], "the fee comes on top");
  assert.deepEqual(amounts(chooseCoins(coins, { amount: 7n * XMR, rate })), [5n, 3n]);
  assert.deepEqual(amounts(chooseCoins(coins, { amount: null, rate })), [5n, 3n, 2n, 1n]);
  assert.deepEqual(amounts(chooseCoins(coins, { amount: XMR / 2n, rate, mustReplace: new Set([coins[2]!.keyImage]) })), [3n]);
  assert.deepEqual(amounts(chooseCoins(coins, { amount: 4n * XMR, rate, mustReplace: new Set([coins[2]!.keyImage]) })), [3n, 2n]);
  throwsCode(() => chooseCoins(coins, { amount: XMR, rate, mustReplace: new Set(["gone"]) }), "not_enough");
  throwsCode(() => chooseCoins(coins, { amount: 12n * XMR, rate }), "not_enough");
  throwsCode(() => chooseCoins([], { amount: null, rate }), "not_enough");
  // Dust costs more to move than it holds.
  assert.deepEqual(chooseCoins([...coins, coin(1000n)], { amount: null, rate }).length, 4);
  throwsCode(() => chooseCoins([coin(1000n)], { amount: null, rate }), "not_enough");

  const many = Array.from({ length: 300 }, (_, i) => coin(XMR + BigInt(i)));
  assert.equal(chooseCoins(many, { amount: null, rate }).length, MOST_COINS);
  throwsCode(() => chooseCoins(many, { amount: 121n * XMR, rate }), "too_many_coins");

  for (let run = 0; run < 3000; run += 1) {
    const some = Array.from({ length: 1 + (run % 20) }, (_, i) => coin(BigInt(`0x${hex(scalarBytes(hashToScalar(varint(run), varint(i)))).slice(0, 12)}`) >> BigInt(run % 9)));
    const amount = BigInt(`0x${hex(scalarBytes(hashToScalar(varint(run)))).slice(0, 12)}`) >> BigInt(run % 7);
    try {
      const chosen = chooseCoins(some, { amount, rate });
      assert.equal(new Set(chosen).size, chosen.length);
      assert.ok(sumOf(chosen) > amount);
    } catch (error) {
      assert.equal((error as { code: string }).code, "not_enough");
      assert.ok(sumOf(some) < amount + rate.perByte * BigInt(1000 + 1420 * some.length));
    }
  }
});

// ---- The wallet's memory

const id = (n: number) => n.toString(16).padStart(64, "0");
const block = (height: number, branch = 0, coins: Coin[] = [], spent: string[] = []): ScannedBlock => ({ height, hash: id(height * 10 + branch), prev: id((height - 1) * 10 + branch), time: 0, coins: coins.map((row) => ({ ...row, output: 0 })), spent });

void test("blocks are added in order and taken back", () => {
  const state = newState(0);
  assert.equal(state.next, 1);
  const [a, b] = [coin(5n), coin(7n)];
  addBlock(state, block(1, 0, [a]));
  throwsCode(() => addBlock(state, block(1)), "chain_moved");
  throwsCode(() => addBlock(state, block(3)), "chain_moved");
  throwsCode(() => addBlock(state, block(2, 1)), "chain_moved");
  addBlock(state, block(2, 0, [b], [a.keyImage]));
  addBlock(state, block(3));
  assert.deepEqual(coinsOf(state).map((row) => row.amount), ["7"]);
  takeBack(state, 2);
  assert.equal(state.next, 2);
  assert.deepEqual(coinsOf(state).map((row) => row.amount), ["5"]);
  addBlock(state, { ...block(2, 1), prev: id(10) });
  assert.deepEqual(coinsOf(readState(JSON.stringify(state))).map((row) => row.amount), ["5"]);
  takeBack(state, 0);
  assert.deepEqual(state, newState(1));
});

void test("random branches end the same as reading only the winning one", () => {
  for (let run = 0; run < 200; run += 1) {
    const random = (limit: number, salt: number) => Number(hashToScalar(varint(run), varint(salt)) % BigInt(limit));
    const state = newState(1);
    const chain: ScannedBlock[] = [];
    for (let step = 0; step < 60; step += 1) {
      if (chain.length && random(5, step * 4) === 0) {
        const height = chain.length + 1 - random(Math.min(chain.length, 9), step * 4 + 1) - 1;
        chain.length = Math.max(0, height - 1);
        takeBack(state, Math.max(1, height));
      }
      const height = chain.length + 1;
      const known = chain.flatMap((row) => row.coins.map((found) => found.keyImage)).filter((image) => !chain.some((row) => row.spent.includes(image)));
      const next = { ...block(height, 0, random(2, step * 4 + 2) ? [coin(BigInt(step + 1))] : [], random(3, step * 4 + 3) || !known.length ? [] : [known[0]!]), hash: id(step + 1000), prev: chain.at(-1)?.hash ?? id(0) };
      chain.push(next);
      addBlock(state, next);
    }
    const fresh = newState(1);
    for (const row of chain) addBlock(fresh, row);
    assert.deepEqual(state, fresh);
  }
});

void test("blocks read before their turn, in any order and with wrong reports of spending, end the same as reading in order", () => {
  for (let run = 0; run < 200; run += 1) {
    const random = (limit: number, salt: number) => Number(hashToScalar(varint(run), varint(salt)) % BigInt(limit));
    const chain: ScannedBlock[] = [];
    const unspent: string[] = [];
    for (let height = 1; height <= 150; height += 1) {
      const coins = random(4, height * 3) ? [] : [coin(BigInt(height))];
      const spent = unspent.length && !random(6, height * 3 + 1) ? unspent.splice(random(unspent.length, height * 3 + 2), 1) : [];
      unspent.push(...coins.map((row) => row.keyImage));
      chain.push(block(height, 0, coins, spent));
    }
    const state = newState(1);
    for (let step = 0; step < 25; step += 1) {
      const known = chain[random(150, 1000 + step)]!;
      addEarly(state, { ...known, txid: known.coins[0]?.txid ?? id(known.height), inputs: known.spent });
    }
    assert.deepEqual(readState(JSON.stringify(state)), state);
    const spent = new Set(state.early.flatMap((early) => chain[early.height - 1]!.spent));
    assert.ok(!coinsOf(state).some((row) => spent.has(row.keyImage)), "whichever was read first, a spent coin isn't there");
    // What nodes say at the newest block about coins spent some time before, or about ones that weren't.
    for (const [i, row] of state.coins.entries()) if (random(2, 2000 + i)) row.spentAt ??= 150;
    const early = state.early[0]!;
    dropEarly(state, early);
    assert.ok(!state.coins.some((row) => row.txid === early.txid || row.spentAt === early.height));
    const fresh = newState(1);
    for (const next of chain) {
      addBlock(state, next);
      addBlock(fresh, next);
    }
    assert.deepEqual(state, fresh);
  }
});

void test("a key that was used twice counts once, whichever comes first, and never again once spent", () => {
  const small = coin(1n);
  const large = coin(9n, { key: small.key, keyImage: small.keyImage });
  for (const pair of [[small, large], [large, small]]) {
    const state = newState(1);
    addBlock(state, block(1, 0, [pair[0]!]));
    addBlock(state, block(2, 0, [pair[1]!]));
    assert.deepEqual(coinsOf(state).map((row) => row.amount), ["9"]);
    addBlock(state, block(3, 0, [], [small.keyImage]));
    assert.deepEqual(coinsOf(state), []);
    for (let height = 4; height < REORG_BLOCKS + 10; height += 1) addBlock(state, block(height));
    assert.deepEqual([state.coins.length, state.gone.length], [0, 1], "spent long ago, so only the note is left");
    addBlock(state, block(REORG_BLOCKS + 10, 0, [large]));
    assert.deepEqual(coinsOf(state), []);
  }
});

void test("when a coin can be spent", () => {
  const tip = (height: number, time = 0) => ({ height, hash: "", time });
  assert.equal(isSpendable(coin(1n, { height: 100 }), tip(108)), false);
  assert.equal(isSpendable(coin(1n, { height: 100 }), tip(109)), true);
  assert.equal(isSpendable(coin(1n, { height: 100, unlockBlock: 160 }), tip(158)), false);
  assert.equal(isSpendable(coin(1n, { height: 100, unlockBlock: 160 }), tip(159)), true);
  assert.equal(isSpendable(coin(1n, { unlockTime: 1_700_000_000 }), tip(999, 1_700_000_000)), false);
  assert.equal(isSpendable(coin(1n, { unlockTime: 1_700_000_000 }), tip(999, 1_700_007_200)), true);
});

void test("a saved state that was changed or cut off is refused", () => {
  const state = newState(5);
  addBlock(state, block(5, 0, [coin(5n)]));
  const good = JSON.stringify(state);
  readState(good);
  const change = (edit: (state: WalletState) => void) => {
    const copy = JSON.parse(good) as WalletState;
    edit(copy);
    return JSON.stringify(copy);
  };
  const bad = [
    "", "null", "[]", good.slice(0, -1),
    change((s) => { s.next = 4; }), change((s) => { s.next = -1; }), change((s) => { (s as { version: number }).version = 2; }),
    change((s) => { s.hashes = ["x"]; }), change((s) => { s.coins[0]!.amount = "-1"; }), change((s) => { s.coins[0]!.amount = 5 as never; }),
    change((s) => { s.coins[0]!.height = 6; }), change((s) => { s.coins[0]!.keyImage = ""; }), change((s) => { s.coins = {} as never; }), change((s) => { s.gone = ["zz"]; }),
    change((s) => { s.early = [{ height: 5, hash: id(1), txid: id(2), final: false, spends: [] }]; }), change((s) => { s.early = [{ height: 9, hash: id(1), txid: "", final: false, spends: [] }]; }), change((s) => { s.early = [{ height: 9, hash: "", txid: id(2), final: false, spends: [] }]; }), change((s) => { delete (s as Partial<WalletState>).early; }),
  ];
  for (const text of bad) throwsCode(() => readState(text), "bad_state");
});

// ---- Reading what others send

void test("the binary format, there and back, and any damage to it", () => {
  const object = { a: 5n, b: true, c: Uint8Array.from([1, 2, 3]), d: [{ x: 1n }, { x: 2n ** 64n - 1n }], e: [1n, 2n], f: new Uint8Array(70), g: { h: new Uint8Array(20_000) } };
  const bytes = writeEpee(object);
  assert.deepEqual(JSON.stringify(readEpee(bytes), (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)), JSON.stringify(object, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)));
  for (let length = 0; length < 300; length += 1) assert.throws(() => readEpee(bytes.slice(0, length)), RangeError);
  assert.throws(() => readEpee(Uint8Array.from([...bytes, 0])), RangeError);
  // Nested without end, and a list of a billion.
  const header = bytes.slice(0, 9);
  assert.throws(() => readEpee(Uint8Array.from([...header, 4, ...new Array<number[]>(5000).fill([1, 97, 12, 4]).flat()])), RangeError);
  assert.throws(() => readEpee(Uint8Array.from([...header, 4, 1, 97, 0x85, 0xfe, 0xff, 0xff, 0xff])), RangeError);
  for (let run = 0; run < 20_000; run += 1) {
    const damaged = bytes.slice(0, 200);
    damaged[9 + (run % 191)]! = (run * 7919) >> 5;
    try { readEpee(damaged); } catch (error) { assert.ok(error instanceof RangeError, String(error)); }
  }
});

void test("numbers have one form only", () => {
  for (const value of [0n, 1n, 127n, 128n, 2n ** 32n, 2n ** 64n - 1n]) assert.equal(new Reader(varint(value)).varint(), value);
  for (const bytes of [[0x80], [0x80, 0], [0xff, 0x80, 0], varint(2n ** 64n), new Array<number>(11).fill(0x80)]) assert.throws(() => new Reader(Uint8Array.from(bytes)).varint(), RangeError);
});

void test("shared secrets come out the same from both sides", () => {
  for (let run = 1; run < 30; run += 1) {
    const [r, v] = [hashToScalar(varint(run)), hashToScalar(varint(run + 1000))];
    assert.deepEqual(sharedPoint(r, ed25519.Point.BASE.multiply(v)), sharedPoint(v, ed25519.Point.BASE.multiply(r)));
  }
});

void test("a node that never answers doesn't hold up the others, and no more are asked than needed", async () => {
  const never = () => new Promise<Uint8Array>(() => undefined);
  const says = (byte: number) => async () => Uint8Array.of(byte);
  const lost = () => Promise.reject(new Error("down"));
  const run = async (...nodes: MoneroNode[]) => {
    let asked = 0;
    const answer = await agreed(nodes, 2, (node) => ((asked += 1), node("json_rpc", new Uint8Array())), (a, b) => a[0] === b[0], 20).then((same) => same.map((bytes) => bytes[0]), (error: MoneroError) => error.code);
    return { answer, asked };
  };
  assert.deepEqual(await run(never, says(1), says(1), says(1)), { answer: [1, 1], asked: 3 });
  assert.deepEqual(await run(never, never, never, says(1), says(1)), { answer: [1, 1], asked: 5 });
  assert.deepEqual(await run(says(1), says(1), says(1)), { answer: [1, 1], asked: 2 });
  assert.deepEqual(await run(says(2), says(1), lost, says(1)), { answer: [1, 1], asked: 4 });
  assert.deepEqual(await run(says(1), says(2), says(3)), { answer: "nodes_disagree", asked: 3 });
  assert.deepEqual(await run(says(1)), { answer: "nodes_disagree", asked: 1 });
  assert.deepEqual(await run(), { answer: "nodes_disagree", asked: 0 });
});
