/**
 * What the random numbers of a signature are worth. Everything is made up here but the coin and the mathematics, so no network is
 * needed: a chain of 3000 blocks, one of which pays us.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hex, join, littleEndian, unhex, varint } from "../src/bytes.ts";
import { G, hashToScalar } from "../src/curve.ts";
import { Engine, type RingMember } from "../src/engine.ts";
import { readTransaction } from "../src/transaction.ts";
import { engineFile } from "./helpers.ts";
import { keyBytes, testKeys } from "./network.ts";

const keys = testKeys("alice");
const bob = testKeys("bob").address;
const row = (JSON.parse(readFileSync(new URL("transactions.json", import.meta.url), "utf8")) as { what: string; transaction: string }[]).find(({ what }) => what === "own")!;
const BLOCKS = 3000;
const OURS = 1500;

/** An engine that knows one coin, and that coin among its decoys. */
async function ready() {
  const raw = unhex(row.transaction);
  const tx = readTransaction(raw);
  // Without signatures: everything up to the commitments.
  const last = tx.outputs[1]!.commitment;
  const end = raw.findIndex((_, at) => last.every((byte, i) => raw[at + i] === byte)) + 32;
  const reward = join([2, 60, 1, 255], varint(OURS), [1, 0, 3], new Uint8Array(32).fill(7), [9, 0, 0]);
  const block = join([16, 16, 5], new Uint8Array(32), [0, 0, 0, 0], reward, [1], new Uint8Array(32).fill(1));
  const engine = await Engine.start(engineFile());
  engine.open({ ...keyBytes(keys), lastAddress: 0, keyImages: [] });
  engine.distribution({ tip: BLOCKS, first: 1, base: 0n, counts: new Uint8Array(BLOCKS).fill(3) });
  const [coin] = engine.scan(join(littleEndian(block.length, 4), block, littleEndian(1, 4), littleEndian(end, 4), raw.subarray(0, end))).coins;
  const point = (what: string) => hex(G.multiply(hashToScalar(new TextEncoder().encode(what))).toBytes());
  const outputs: RingMember[] = [];
  for (;;) {
    const answer = engine.ring({ coin: coin!.raw, height: OURS, tip: BLOCKS, seed: "42".repeat(32), outputs });
    if ("ring" in answer) return { engine, ring: answer.ring, coin: coin! };
    for (const index of answer.need) outputs.push(index === coin!.globalIndex ? { index, key: coin!.key, commitment: hex(tx.outputs[coin!.output]!.commitment), unlocked: true } : { index, key: point(`${index} key`), commitment: point(`${index} amount`), unlocked: true });
  }
}

/** The 16 responses of a transaction's only signature. */
function responses(transaction: string) {
  const bytes = unhex(transaction);
  const from = bytes.length - 32 - 18 * 32;
  return Array.from({ length: 16 }, (_, i) => hex(bytes.subarray(from + i * 32, from + i * 32 + 32)));
}
const { engine, ring, coin } = await ready();
const sign = (amount: number, seed: string) => engine.sign({ rings: [ring], network: "mainnet", address: bob, amount: String(amount), feePerByte: "20000", feeRounding: "10000", seed }).transaction;
const shared = (a: string, b: string) => {
  const [one, two] = [responses(a), responses(b)];
  return one.flatMap((response, i) => (response === two[i] ? [i] : []));
};

void test("with fresh random numbers two signatures of the same coin have nothing in common", () => {
  for (let run = 0; run < 20; run += 1) assert.deepEqual(shared(sign(1000 + run, hex(crypto.getRandomValues(new Uint8Array(64)))), sign(1000 + run, hex(crypto.getRandomValues(new Uint8Array(64))))), []);
});

void test("random numbers that repeat don't tell which coin is spent", () => {
  const seed = "17".repeat(64);
  const [one, two] = [sign(1000, seed), sign(2000, seed)];
  const same = shared(one, two);
  const place = readTransaction(unhex(one)).inputs[0]!.ring.indexOf(BigInt(coin.globalIndex));
  console.log(`responses in common: ${same.length} of 16; the real coin is number ${place}, missing is ${Array.from({ length: 16 }, (_, i) => i).filter((i) => !same.includes(i))}`);
  assert.deepEqual(same, []);
});
