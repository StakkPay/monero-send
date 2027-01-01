/** Money that really is ours, in transactions made to break whoever reads them. A wallet that stops reading at one such block can't be used again. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join, littleEndian, unhex, varint } from "../src/bytes.ts";
import { Engine } from "../src/engine.ts";
import type { Chain } from "../src/nodes.ts";
import { MoneroSession } from "../src/session.ts";
import { addBlock, coinsOf, newState, readState } from "../src/state.ts";
import { readTransaction } from "../src/transaction.ts";
import { engineFile } from "./helpers.ts";
import { keyBytes, testKeys } from "./network.ts";

const [row] = (JSON.parse(readFileSync(new URL("transactions.json", import.meta.url), "utf8")) as { what: string; transaction: string; wanted: { ownAddress: string } }[]).filter(({ what }) => what === "own");
const keys = testKeys("alice");
const raw = unhex(row!.transaction);

/** Without signatures, as nodes send it: head, extra, and what follows it. */
const tx = readTransaction(raw);
const list = join(varint(tx.inputs.length), ...tx.inputs.map(({ ring, keyImage }) => join([2, 0, 16], ...ring.map((at, i) => varint(at - (i ? ring[i - 1]! : 0n))), unhex(keyImage))));
const outputs = join([2], ...tx.outputs.map(({ key, viewTag }) => join([0, 3], key, [viewTag])));
const amounts = join([6], varint(tx.fee), ...tx.outputs.map((output) => output.hiddenAmount), ...tx.outputs.map((output) => output.commitment));
const goodExtra = join([1], tx.publicKey, [2, 9, 1], tx.hiddenPaymentId);
const transaction = ({ unlock = varint(0), extra = goodExtra, base = amounts, outs = outputs } = {}) => join(varint(2), unlock, list, outs, varint(extra.length), extra, base);

/** One block with a reward for nobody, as `scan` takes it. */
function frame(...transactions: Uint8Array[]) {
  const reward = join([2, 60, 1, 255, 1, 1, 0, 3], new Uint8Array(32).fill(7), [9, 0, 0]);
  const block = join([16, 16, 5], new Uint8Array(32), [0, 0, 0, 0], reward, varint(transactions.length), ...transactions.map((_, i) => new Uint8Array(32).fill(i + 1)));
  return join(littleEndian(block.length, 4), block, littleEndian(transactions.length, 4), ...transactions.map((bytes) => join(littleEndian(bytes.length, 4), bytes)));
}

async function reader() {
  const engine = await Engine.start(engineFile());
  engine.open({ ...keyBytes(keys), lastAddress: 0, keyImages: [] });
  engine.distribution({ tip: 1, first: 1, base: 0n, counts: Uint8Array.of(3) });
  return engine;
}

void test("the block made here is one the engine reads, with our coins in it", async () => {
  assert.equal(row!.wanted.ownAddress, keys.address);
  assert.equal((await reader()).scan(frame(transaction())).coins.length, 2);
});

void test("a lock of any length can be saved", async () => {
  const engine = await reader();
  for (const unlock of [1n, 499_999_999n, 500_000_000n, 2n ** 53n, 2n ** 60n, 2n ** 64n - 1n]) {
    const state = newState(1);
    addBlock(state, engine.scan(frame(transaction({ unlock: varint(unlock) }))));
    assert.equal(coinsOf(state).length, 2);
    assert.deepEqual(readState(JSON.stringify(state)), state, `unlock ${unlock}`);
  }
});

void test("nothing a sender writes stops the engine", async () => {
  const engine = await reader();
  let seed = 12345;
  const dice = (of: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % of;
  const bytes = (length: number) => Uint8Array.from({ length }, () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
  const field = [
    () => join([1], bytes(32)), () => join([1], tx.publicKey), () => join([2, 9, 1], bytes(8)), () => join([2, 33, 0], bytes(32)), () => join([2, 0]),
    () => { const length = dice(256); return join([2], varint(length), [127], bytes(Math.max(0, length - 1))); },
    () => { const count = dice(6); return join([4], varint(count), bytes(count * 32)); },
    () => join([4], varint(2n ** BigInt(dice(64)))), () => join([2], varint(2n ** BigInt(dice(64)))), () => join([0], new Uint8Array(dice(300))),
    () => join([3], varint(33), varint(dice(9)), bytes(32)), () => join([0xde], varint(dice(200)), bytes(dice(200))), () => bytes(dice(80)),
  ];
  let found = 0;
  for (let run = 0; run < 6000; run += 1) {
    const extra = join(...Array.from({ length: dice(5) }, () => field[dice(field.length)]!()), ...(dice(3) ? [goodExtra] : []), ...Array.from({ length: dice(4) }, () => field[dice(field.length)]!()), ...(dice(50) ? [] : [new Uint8Array(70_000)]));
    const base = amounts.slice();
    const outs = outputs.slice();
    if (!dice(3)) base[dice(base.length)]! ^= 1 << dice(8);
    if (!dice(3)) outs[dice(outs.length)]! ^= 1 << dice(8);
    try {
      found += engine.scan(frame(transaction({ extra, base, outs }))).coins.length;
    } catch (error) {
      // Refused is fine: no node would have such a transaction in a block. Stopped is not.
      assert.equal((error as { code: string }).code, "bad_node", `run ${run}: ${(error as Error).message}`);
    }
  }
  assert.ok(found > 3000, `${found} coins were found among it`);
});

void test("keys are overwritten: the caller's when they are handed over, the engine's when it closes", async () => {
  const mine = keyBytes(keys);
  const engine = await Engine.start(engineFile());
  const { memory } = (engine as unknown as { exports: { memory: WebAssembly.Memory } }).exports;
  const holds = (key: Uint8Array) => Buffer.from(memory.buffer).includes(Buffer.from(key));
  const session = MoneroSession.start({ engine, chain: { votes: 2 } as Chain, network: "mainnet", address: keys.address, state: newState(1) });
  session.unlock(mine, 0);
  assert.ok([mine.spendKey, mine.viewKey].every((key) => key.every((byte) => byte === 0)));
  assert.ok(holds(keyBytes(keys).viewKey), "the engine works with the view key");
  session.close();
  assert.ok(Buffer.from(memory.buffer).every((byte) => byte === 0));
  assert.ok(!session.isUnlocked);
});
