/** Every kind of payment, on a real network, with the official wallet as referee. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hex, unhex } from "../src/bytes.ts";
import { MOST_COINS } from "../src/choose.ts";
import { readTransaction } from "../src/index.ts";
import type { MoneroSession, Prepared } from "../src/index.ts";
import { openSession, referee, refuses, send, XMR } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

const alice = testKeys("alice");
const bob = testKeys("bob");
let network: TestNetwork;
let session: MoneroSession;
let addresses: string[];

interface Transfer {
  txid: string;
  amount: number;
  payment_id: string;
  fee: number;
  subaddr_index: { minor: number };
}
/** What the official wallet says Bob got with this transaction. */
async function received(id: string) {
  await network.open("bob");
  const { in: found = [] } = await network.call<{ in?: Transfer[] }>("get_transfers", { in: true });
  return found.filter((transfer) => transfer.txid === id);
}

before(async () => {
  network = await TestNetwork.start();
  await network.restore("alice", alice);
  await network.call("create_address", { account_index: 0, count: 5 });
  addresses = (await network.call<{ addresses: { address: string }[] }>("get_address")).addresses.map((row) => row.address);
  await network.restore("bob", bob);
  await network.pay([
    { address: alice.address, amount: Number(5n * XMR) },
    { address: addresses[1]!, amount: Number(XMR) },
    { address: addresses[3]!, amount: Number(2n * XMR) },
    { address: addresses[5]!, amount: 123_456_789_012 },
  ]);
  await network.mine(1);
  session = await openSession(network.chain(3), alice, { lastAddress: 5 });
});
after(async () => {
  session?.close();
  await network?.stop();
});

void test("coins of several addresses are found, and locked for ten blocks", async () => {
  const balance = await referee(network, "alice", session);
  assert.equal(balance.total, 8n * XMR + 123_456_789_012n);
  assert.equal(balance.spendable, 0n);
  assert.equal(balance.nextUnlock, (await network.height()) + 10);
  await refuses(session.prepare({ address: bob.address, amount: XMR }), "not_enough");
  await network.mine(8);
  assert.equal((await referee(network, "alice", session)).spendable, 0n);
  await network.mine(1);
  assert.equal((await referee(network, "alice", session)).spendable, balance.total);
});

void test("a payment to a main address", async () => {
  const prepared = await session.prepare({ address: bob.address, amount: 1_234_567_890_123n });
  assert.equal(prepared.keyImages.length, 1, "one coin is enough");
  await send(network, prepared);
  await network.mine(1);
  const [got] = await received(prepared.id);
  assert.equal(BigInt(got!.amount), 1_234_567_890_123n);
  assert.equal(BigInt(got!.fee), prepared.fee);
  assert.equal((await referee(network, "alice", session)).total, 8n * XMR + 123_456_789_012n - prepared.amount - prepared.fee);
});

void test("a payment to a subaddress", async () => {
  await network.open("bob");
  const { address } = await network.call<{ address: string }>("create_address", { account_index: 0 });
  const prepared = await session.prepare({ address, amount: 1n });
  await send(network, prepared);
  await network.mine(1);
  const [got] = await received(prepared.id);
  assert.equal(got!.amount, 1);
  assert.equal(got!.subaddr_index.minor, 1);
  await referee(network, "alice", session);
});

void test("a payment to an integrated address carries its payment ID", async () => {
  await network.open("bob");
  const { integrated_address: address } = await network.call<{ integrated_address: string }>("make_integrated_address", { payment_id: "0123456789abcdef" });
  await network.mine(10);
  await session.sync();
  const prepared = await session.prepare({ address, amount: XMR / 2n });
  await send(network, prepared);
  await network.mine(1);
  const [got] = await received(prepared.id);
  assert.equal(BigInt(got!.amount), XMR / 2n);
  assert.equal(got!.payment_id, "0123456789abcdef");
  await referee(network, "alice", session);
});

void test("a payment to ourselves", async () => {
  await network.mine(10);
  await session.sync();
  for (const address of [alice.address, addresses[3]!]) {
    const before = session.balance().total;
    const prepared = await session.prepare({ address, amount: XMR / 10n });
    await send(network, prepared);
    await network.mine(10);
    assert.equal((await referee(network, "alice", session)).total, before - prepared.fee);
  }
});

void test("everything at once leaves nothing behind", async () => {
  const { total, spendable } = session.balance();
  assert.equal(total, spendable);
  const prepared = await session.prepare({ address: bob.address, amount: null });
  assert.equal(prepared.amount + prepared.fee, total);
  assert.equal(prepared.change, 0n);
  await send(network, prepared);
  await network.mine(1);
  assert.equal(BigInt((await received(prepared.id))[0]!.amount), prepared.amount);
  assert.equal((await referee(network, "alice", session)).total, 0n);
  await network.mine(10);
  await session.sync();
  // The change of nothing is an output too. It isn't worth spending.
  await refuses(session.prepare({ address: bob.address, amount: null }), "not_enough");
  await refuses(session.prepare({ address: bob.address, amount: 1n }), "not_enough");
});

void test("many small coins", { timeout: 240_000 }, async () => {
  const each = 50_000_000_000n;
  const coins = 135;
  for (let left = coins; left > 0; left -= 15) {
    await network.pay(Array.from({ length: 15 }, () => ({ address: alice.address, amount: Number(each) })));
    await network.mine(1);
  }
  await network.mine(10);
  const { total } = await referee(network, "alice", session);
  assert.equal(total, each * BigInt(coins));

  const some = await session.prepare({ address: bob.address, amount: each * 30n });
  assert.ok(some.keyImages.length >= 31 && some.keyImages.length <= 45, `${some.keyImages.length} coins`);
  await send(network, some);
  await network.mine(1);
  assert.equal(BigInt((await received(some.id))[0]!.amount), each * 30n);
  await referee(network, "alice", session);

  for (let left = 45; left > 0; left -= 15) {
    await network.pay(Array.from({ length: 15 }, () => ({ address: alice.address, amount: Number(each) })));
    await network.mine(1);
  }
  await network.mine(10);
  await session.sync();
  // More than fit in one transaction: a payment that needs them all is refused with what is possible, "everything" takes the most.
  await assert.rejects(session.prepare({ address: bob.address, amount: each * 125n }), (error: { code: string; most: bigint }) => {
    assert.equal(error.code, "too_many_coins");
    assert.ok(error.most > 0n && error.most < each * BigInt(MOST_COINS));
    return true;
  });
  const most = await session.prepare({ address: bob.address, amount: null });
  assert.equal(most.keyImages.length, MOST_COINS);
  await send(network, most);
  await network.mine(1);
  assert.equal(BigInt((await received(most.id))[0]!.amount), most.amount);
  await referee(network, "alice", session);
});

void test("just enough, and one too little", async () => {
  await network.mine(10);
  await session.sync();
  const { spendable } = session.balance();
  let all = await session.prepare({ address: bob.address, amount: null });
  await refuses(session.prepare({ address: bob.address, amount: all.amount + 10n ** 9n }), "not_enough");
  await refuses(session.prepare({ address: bob.address, amount: spendable }), "not_enough");
  await refuses(session.prepare({ address: bob.address, amount: 2n ** 64n - 1n }), "not_enough");
  // Another payment has other decoys, and with them it can be a byte longer and cost more. Then it's really too little.
  let exact: Prepared | null = null;
  for (let i = 0; i < 20 && !exact; i += 1) {
    exact = await session.prepare({ address: bob.address, amount: all.amount }).catch((error: { code?: string }) => (assert.equal(error.code, "not_enough"), null));
    if (!exact || exact.change) (exact = null), (all = await session.prepare({ address: bob.address, amount: null }));
  }
  assert.ok(exact);
  assert.equal(exact.fee + exact.amount, spendable);
  assert.equal(exact.change, 0n);
  await send(network, exact);
  await network.mine(1);
  assert.equal((await referee(network, "alice", session)).total, 0n);
});

void test("a coin the sender locked for longer, by block", async () => {
  // The network no longer takes such payments, so a miner's reward stands in: it is locked for 60 blocks.
  await network.mine(1, alice.address);
  await network.mine(58);
  const locked = await referee(network, "alice", session);
  assert.ok(locked.total > 0n);
  assert.equal(locked.spendable, 0n);
  assert.equal(locked.nextUnlock, (await network.height()) + 2);
  await network.mine(1);
  const open = await referee(network, "alice", session);
  assert.equal(open.spendable, open.total);
  const prepared = await session.prepare({ address: bob.address, amount: XMR });
  await send(network, prepared);
  await network.mine(1);
  await referee(network, "alice", session);
});

void test("the same payment made twice shares nothing but its coins", async () => {
  // Two transactions made with the same random numbers would give away the spend key, or link the two on the chain.
  await network.mine(10);
  await session.sync();
  const read = async () => {
    const { transaction } = await session.prepare({ address: bob.address, amount: XMR });
    const { inputs, outputs, publicKey, pseudoOutputs } = readTransaction(unhex(transaction));
    return { images: inputs.map((coin) => coin.keyImage), once: [publicKey, ...pseudoOutputs, ...outputs.flatMap((output) => [output.key, output.commitment])].map(hex) };
  };
  const [first, second] = [await read(), await read()];
  assert.deepEqual(first.images, second.images);
  assert.equal(new Set([...first.once, ...second.once]).size, first.once.length + second.once.length);
});
