/** Taking over single transactions without reading the chain: what is found is as sure as ever, the rest can be found later. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newState, readState, type MoneroSession, type TransactionProof } from "../src/index.ts";
import { askDistribution } from "../src/nodes.ts";
import { hex, unhex } from "../src/bytes.ts";
import { SOON_READ } from "../src/session.ts";
import { coinsOf } from "../src/state.ts";
import { openSession, referee, refuses, send, XMR } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

const alice = testKeys("alice");
const bob = testKeys("bob");
let network: TestNetwork;
/** What paid 3, 2 and 1 XMR. The first two share a block with other payments. */
const paid: string[] = [];
let proofs: TransactionProof[];

const pay = async (address: string, amount: bigint) => (await network.pay([{ address, amount: Number(amount * XMR) }])).tx_hash;
const proofsOf = (ids: string[]) => Promise.all(ids.map((id) => network.proof(id)));
const total = (session: MoneroSession) => session.balance().total / XMR;

before(async () => {
  network = await TestNetwork.start();
  await network.restore("alice", alice);
  await pay(bob.address, 1n);
  paid.push(await pay(alice.address, 3n), await pay(alice.address, 2n));
  await pay(bob.address, 1n);
  await network.mine(5);
  paid.push(await pay(alice.address, 1n));
  await network.mine(15);
  proofs = await proofsOf(paid);
  assert.ok((await network.height()) > SOON_READ + 100, "or everything would be read");
});
after(async () => network?.stop());

void test("a proven transaction brings its coins, with everything it takes to spend them", async () => {
  const chain = network.chain();
  const session = await openSession(chain, alice);
  assert.equal(await session.syncAt([...proofs].reverse()), 0);
  assert.equal(session.state.next, 1);
  assert.ok(!chain.asked.some(({ route }) => route === "get_blocks.bin"), "no node hears which transactions matter");
  assert.equal(total(session), 6n);
  const full = await openSession(network.chain(), alice);
  await referee(network, "alice", full);
  // Byte for byte what reading everything finds: amount, key image and place in the chain.
  const sorted = (from: MoneroSession) => coinsOf(from.state).sort((a, b) => (a.key < b.key ? -1 : 1));
  assert.deepEqual(sorted(session), sorted(full));
  assert.deepEqual(readState(JSON.stringify(session.state)), session.state);

  const prepared = await session.prepare({ address: bob.address, amount: 5n * XMR });
  await send(network, prepared);
  await network.mine(10);
  await session.syncAt(await proofsOf([prepared.id]));
  const change = 6n * XMR - prepared.amount - prepared.fee;
  assert.equal(session.balance().total, change, "our own payment brings the change and takes the coins");
  assert.equal((await referee(network, "alice", session)).total, change);
  assert.deepEqual(session.state.early, []);
  session.close();
  full.close();
});

void test("what was left out is missing, and found by reading everything", async () => {
  const session = await openSession(network.chain(), bob);
  await network.restore("bob", bob);
  await session.syncAt(proofs);
  assert.equal(total(session), 0n, "somebody else's payments bring nothing");
  assert.ok(session.unread > SOON_READ);
  await refuses(session.prepare({ address: alice.address, amount: XMR }), "not_enough");
  assert.ok((await referee(network, "bob", session)).total >= 2n * XMR);
  assert.equal(session.unread, 0);
  session.close();
});

void test("subaddresses, locked money and several coins at once are found the same way", async () => {
  const shop = testKeys("a shop");
  await network.restore("shop", shop);
  const { address } = await network.call<{ address: string }>("create_address", { account_index: 0, count: 1 });
  const { tx_hash: both } = await network.pay([{ address, amount: Number(XMR) }, { address, amount: Number(2n * XMR) }]);
  await network.mine(1);
  const { tx_hash: reward } = await network.pay([{ address: shop.address, amount: Number(4n * XMR) }]);
  await network.mine(1);
  const session = await openSession(network.chain(), shop, { lastAddress: 1 });
  await session.syncAt(await proofsOf([both, reward]));
  assert.equal(total(session), 7n);
  assert.equal(session.balance().spendable, 0n, "ten blocks have to pass first");
  assert.deepEqual(coinsOf(session.state).map((coin) => coin.address).sort((a, b) => a - b), [0, 1, 1]);
  assert.equal((await referee(network, "shop", session)).total, 7n * XMR);
  session.close();
});

void test("the same proof twice counts once, and a payment told of before the coin it spends can't be made again", async () => {
  const twice = testKeys("told twice");
  const ids = [await pay(twice.address, 2n), await pay(twice.address, 3n)];
  await network.mine(11);
  const proven = await proofsOf(ids);
  const session = await openSession(network.chain(), twice);
  assert.equal(await session.syncAt([...proven, ...proven]), 0);
  assert.equal(total(session), 5n);
  await session.syncAt(proven);
  assert.equal(total(session), 5n);
  const everything = await session.prepare({ address: bob.address, amount: null });
  await send(network, everything);
  await network.mine(1);

  const other = await openSession(network.chain(), twice);
  await other.syncAt(await proofsOf([everything.id]));
  assert.equal(total(other), 0n);
  await other.syncAt(proven);
  await refuses(other.prepare({ address: bob.address, amount: XMR }), "not_enough");
  assert.equal(total(other), 0n);
  session.close();
  other.close();
});

void test("a forged proof brings nothing, and doesn't stop the good ones", async () => {
  const [good, other] = [proofs[1]!, proofs[2]!];
  const flip = (text: string, at: number) => {
    const bytes = unhex(text);
    bytes[at]! ^= 1;
    return hex(bytes);
  };
  const forged: TransactionProof[] = [
    { ...good, place: good.place + 1 },
    { ...good, place: 2 ** 32 - 1 },
    { ...good, leftOut: flip(good.leftOut, 5) },
    { ...good, block: other.block },
    { ...good, block: flip(good.block, 60) },
    { ...good, block: `${good.block}00` },
    { ...good, transaction: other.transaction },
    { ...good, transaction: `${good.transaction}00` },
    { ...good, transaction: "" },
    { ...good, before: 0 },
    { ...good, before: 10 ** 6 },
    // The bytes are right, but it calls itself something else, or says another block that is in the chain.
    { ...good, txid: other.txid },
    { ...good, hash: other.hash, height: other.height },
  ];
  // Any byte of the transaction, amounts and keys included.
  for (let at = 0; at < good.transaction.length / 2; at += 7) forged.push({ ...good, transaction: flip(good.transaction, at) });
  for (const [i, bad] of forged.entries()) {
    const session = await openSession(network.chain(), alice);
    assert.equal(await session.syncAt([bad, proofs[0]!]), 1, `forgery ${i}`);
    assert.equal(session.state.coins.length, 1);
    session.close();
  }
  // Its block isn't in the chain, or isn't there yet.
  const session = await openSession(network.chain(), alice);
  await session.syncAt([{ ...good, hash: "ab".repeat(32) }, { ...good, height: 10 ** 9 }]);
  assert.deepEqual(session.state.coins, []);
  session.close();
});

void test("a wrong place in the chain can't be spent from, and nothing is signed", async () => {
  // The only number without a proof. Off by a few outputs, it still fits the block.
  const owner = testKeys("wrong place");
  const txid = await pay(owner.address, 2n);
  await pay(bob.address, 1n);
  await network.mine(11);
  const [proof] = await proofsOf([txid]);
  const off = proof!.before === 1 ? 1 : -1;
  const session = await openSession(network.chain(), owner);
  assert.equal(await session.syncAt([{ ...proof!, before: proof!.before + off }]), 0);
  await refuses(session.prepare({ address: bob.address, amount: XMR }), "bad_node");
  // Reading everything puts it right.
  await session.sync();
  await session.prepare({ address: bob.address, amount: XMR });
  session.close();
});

void test("a kept copy of the output counts gives the same places, and one that doesn't fit is refused", async () => {
  const chain = network.chain();
  const { nodes } = await chain.tip();
  const last = 1000;
  const counts = await askDistribution(nodes[0]!, last);
  const session = await openSession({ ...chain, past: async () => ({ ...counts, last }) }, alice);
  await session.syncAt(proofs);
  const plain = await openSession(chain, alice);
  await plain.syncAt(proofs);
  assert.deepEqual(session.state, plain.state);
  const more = counts.counts.slice();
  more[500]! += 1;
  for (const bent of [{ ...counts, last, counts: more }, { ...counts, last, counts: counts.counts.slice(1) }, { ...counts, last: last - 1 }, { ...counts, last, base: 1n }]) {
    const other = await openSession({ ...chain, past: async () => bent }, alice);
    await assert.rejects(other.syncAt(proofs));
    assert.deepEqual(other.state, newState(1));
    other.close();
  }
  session.close();
  plain.close();
});

void test("coins spent elsewhere are noticed when they are chosen, but not because one node says so", async () => {
  const other = testKeys("spends elsewhere");
  await network.restore("elsewhere", other);
  const ids: string[] = [];
  for (const amount of [1n, 2n, 4n, 8n]) ids.push(await pay(other.address, amount));
  await network.mine(11);
  const known = await proofsOf(ids);
  // The official wallet spends all but the last coin.
  await network.open("elsewhere");
  const { transfers } = await network.call<{ transfers: { key_image: string; amount: number }[] }>("incoming_transfers", { transfer_type: "available" });
  for (const coin of transfers.filter((row) => BigInt(row.amount) < 8n * XMR)) await network.call("sweep_single", { address: bob.address, key_image: coin.key_image });

  const waiting = await openSession(network.chain(3), other);
  await waiting.syncAt(known);
  // Not in a block yet, so it isn't settled what happens to them.
  await refuses(waiting.prepare({ address: bob.address, amount: XMR / 2n }), "already_spent");
  waiting.close();
  await network.mine(10);

  const session = await openSession(network.chain(3), other);
  await session.syncAt(known);
  assert.equal(total(session), 15n, "nothing said that they were spent");
  // The rule for a payment that may still arrive comes first.
  const gone = transfers.find((row) => BigInt(row.amount) === XMR)!.key_image;
  await refuses(session.prepare({ address: bob.address, amount: XMR / 2n, mustReplace: new Set([gone]) }), "already_spent");
  const prepared = await session.prepare({ address: bob.address, amount: XMR / 2n });
  assert.equal(prepared.amount + prepared.change + prepared.fee, 8n * XMR);
  assert.equal(total(session), 8n, "one of them made it ask about all");
  assert.equal((await referee(network, "elsewhere", session)).total, 8n * XMR);
  session.close();

  const liar = network.chain(3, async (node, route, _, ask) => {
    const answer = await ask();
    if (route !== "is_key_image_spent" || node) return answer;
    const { spent_status } = JSON.parse(new TextDecoder().decode(answer)) as { spent_status: number[] };
    return new TextEncoder().encode(JSON.stringify({ status: "OK", spent_status: spent_status.map(() => 1) }));
  });
  const lied = await openSession(liar, other);
  await lied.syncAt([known[3]!]);
  await refuses(lied.prepare({ address: bob.address, amount: XMR / 2n }), "already_spent");
  assert.equal(total(lied), 8n, "the coin isn't given up for it");
  lied.close();
});

void test("when the chain switches, coins of the lost blocks go, and come back from where they are now", async () => {
  const switching = testKeys("switching");
  await network.restore("switching", switching);
  const txid = await pay(switching.address, 1n);
  await network.mine(3);
  const [first] = await proofsOf([txid]);
  const session = await openSession(network.chain(), switching);
  await session.syncAt([first!]);
  assert.equal(total(session), 1n);
  const raw = await network.transaction(txid);
  await network.takeBack(3);
  await network.dropPool();
  await network.mine(4);
  await session.syncAt([first!]);
  assert.equal(total(session), 0n);
  assert.equal((await network.send(raw!.as_hex || raw!.pruned_as_hex + raw!.prunable_as_hex)).status, "OK");
  await network.mine(1);
  const [second] = await proofsOf([txid]);
  assert.notEqual(second!.hash, first!.hash);
  await session.syncAt([first!, second!]);
  assert.equal(total(session), 1n);
  assert.equal((await referee(network, "switching", session)).total, XMR);
  session.close();
});
