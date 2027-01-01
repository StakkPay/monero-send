/**
 * Random amounts to random addresses out of random coins, one payment after another, on a real network. After every one
 * the official wallets of both sides have to say what we say. RUNS and SEED repeat or lengthen it.
 */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { after, before, test } from "node:test";
import { MoneroError, type MoneroSession } from "../src/index.ts";
import { keccak } from "../src/curve.ts";
import { fromLittleEndian, littleEndian } from "../src/bytes.ts";
import { openSession, referee, send } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

const RUNS = Number(process.env.RUNS || 40);
const SEED = Number(process.env.SEED || randomInt(2 ** 31));
const alice = testKeys(`alice ${SEED}`);
const bob = testKeys(`bob ${SEED}`);

let drawn = 0;
const draw = () => fromLittleEndian(keccak(littleEndian(SEED, 8), littleEndian((drawn += 1), 8)).subarray(0, 8));
const below = (limit: number) => Number(draw() % BigInt(limit));
/** Amounts of every size: the number of digits is random, then the digits. */
const amount = (digits: number) => 1n + (draw() % 10n ** BigInt(1 + below(digits)));

let network: TestNetwork;
let session: MoneroSession;
let ours: string[];
let theirs: string[];

const addressesOf = async (wallet: string) => {
  await network.open(wallet);
  await network.call("create_address", { account_index: 0, count: 4 });
  const { addresses } = await network.call<{ addresses: { address: string }[] }>("get_address");
  return addresses.map((row) => row.address);
};

before(async () => {
  console.log(`SEED=${SEED}`);
  network = await TestNetwork.start();
  await network.restore("alice", alice);
  await network.restore("bob", bob);
  ours = await addressesOf("alice");
  theirs = await addressesOf("bob");
  await network.open("bob");
  for (let i = 0; i < 3; i += 1) theirs.push((await network.call<{ integrated_address: string }>("make_integrated_address")).integrated_address);
  session = await openSession(network.chain(), alice, { lastAddress: 4 });
});
after(async () => {
  session?.close();
  await network?.stop();
});

void test(`${RUNS} random payments`, { timeout: 600_000 }, async () => {
  let sent = 0;
  let refused = 0;
  let most = 0;
  let received = 0n;
  for (let run = 0; run < RUNS; run += 1) {
    if (run % 4 === 0) {
      await network.pay(Array.from({ length: 2 + below(13) }, () => ({ address: ours[below(ours.length)]!, amount: Number(amount(13)) })));
      await network.mine(10);
    }
    const { total, spendable } = await referee(network, "alice", session);
    const wish = below(6) === 0 ? null : below(3) === 0 ? 1n + (draw() % (spendable + 1n)) : amount(13);
    const address = theirs[below(theirs.length)]!;
    let prepared;
    try {
      prepared = await session.prepare({ address, amount: wish });
    } catch (error) {
      assert.ok(error instanceof MoneroError && error.code === "not_enough", String(error));
      // Only when it really isn't enough: a fee is never more than this here.
      assert.ok(wish === null || wish + 10n ** 11n * 5n > spendable, `${wish} of ${spendable}`);
      refused += 1;
      await network.mine(3);
      continue;
    }
    if (wish !== null) assert.equal(prepared.amount, wish);
    await send(network, prepared);
    await network.mine(1 + below(4));
    received += prepared.amount;
    sent += 1;
    most = Math.max(most, prepared.keyImages.length);
    assert.equal((await referee(network, "alice", session)).total, total - prepared.amount - prepared.fee);
    await network.open("bob");
    assert.equal(BigInt((await network.call<{ balance: number }>("get_balance")).balance), received, "what Bob got");
  }
  console.log(`sent ${sent}, refused ${refused}, at most ${most} coins at once`);
  // How many are refused is up to chance, and each refusal was justified above. This only makes sure the test tested something.
  assert.ok(sent > RUNS / 8);
});
