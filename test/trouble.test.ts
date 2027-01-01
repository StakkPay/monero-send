/** What happens when the network, a node, another wallet or the file itself doesn't behave. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Engine, readState, type MoneroSession } from "../src/index.ts";
import { coinsOf } from "../src/state.ts";
import { readEpee, writeEpee, type EpeeObject } from "../src/epee.ts";
import { engineFile, openSession, referee, refuses, send, XMR } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

const alice = testKeys("alice");
const bob = testKeys("bob");
let network: TestNetwork;
let session: MoneroSession;

before(async () => {
  network = await TestNetwork.start();
  await network.restore("alice", alice);
  await network.pay([3n, 2n, 1n].map((amount) => ({ address: alice.address, amount: Number(amount * XMR) })));
  await network.mine(10);
  session = await openSession(network.chain(), alice);
  await referee(network, "alice", session);
});
after(async () => {
  session?.close();
  await network?.stop();
});

void test("sending the same transaction again, before and after it is in a block, changes nothing", async () => {
  const prepared = await session.prepare({ address: bob.address, amount: XMR / 4n });
  await send(network, prepared);
  // The reply got lost, so it is sent again.
  await send(network, prepared);
  await network.mine(1);
  // A node that has it in a block says the same as the first time.
  await send(network, prepared);
  assert.equal((await network.transaction(prepared.id))?.in_pool, false);
  await network.mine(9);
  assert.equal((await referee(network, "alice", session)).total, 6n * XMR - prepared.amount - prepared.fee);
});

void test("two devices choose the same coin: the network takes one, and the other one stops in time", async () => {
  const other = await openSession(network.chain(), alice);
  await other.sync();
  const [first, second] = await Promise.all([session.prepare({ address: bob.address, amount: XMR / 2n }), other.prepare({ address: bob.address, amount: XMR / 2n })]);
  assert.deepEqual(first.keyImages, second.keyImages);
  await send(network, first);
  const refused = await network.send(second.transaction);
  assert.equal(refused.double_spend, true);
  // It waits in the pool, where no block shows it yet.
  await refuses(other.prepare({ address: bob.address, amount: XMR / 2n }), "already_spent");
  await network.mine(10);
  await referee(network, "alice", session);
  await referee(network, "alice", other);
  other.close();
});

void test("a payment that has to replace an earlier one shares a coin with it", async () => {
  const first = await session.prepare({ address: bob.address, amount: XMR / 3n });
  const inUse = new Set(first.keyImages);
  const apart = await session.prepare({ address: bob.address, amount: XMR / 3n, inUse });
  assert.ok(!apart.keyImages.some((image) => inUse.has(image)));
  for (const amount of [XMR / 3n, 4n * XMR, null]) {
    const instead = await session.prepare({ address: bob.address, amount, mustReplace: inUse });
    assert.ok(instead.keyImages.some((image) => inUse.has(image)));
  }
  const instead = await session.prepare({ address: bob.address, amount: XMR / 5n, mustReplace: inUse });
  await send(network, instead);
  assert.equal((await network.send(first.transaction)).double_spend, true);
  await network.mine(10);
  await referee(network, "alice", session);
});

void test("the chain takes blocks back", async () => {
  const before = session.balance().total;
  const prepared = await session.prepare({ address: bob.address, amount: XMR / 4n });
  await send(network, prepared);
  await network.pay([{ address: alice.address, amount: Number(XMR) }]);
  await network.mine(3);
  assert.equal((await referee(network, "alice", session)).total, before + XMR - prepared.amount - prepared.fee);

  await network.takeBack(5);
  await network.dropPool();
  await network.mine(2);
  await session.sync();
  assert.equal(session.balance().total, before, "neither payment ever happened");

  // It turns up again: the very same transaction, once.
  await send(network, prepared);
  await network.mine(10);
  await session.sync();
  assert.equal(session.balance().total, before - prepared.amount - prepared.fee);
  await referee(network, "alice", session);
});

void test("a state saved and read again goes on where it was", async () => {
  await network.pay([{ address: alice.address, amount: 5 }]);
  await network.mine(1);
  const saved = readState(JSON.stringify(session.state));
  const chain = network.chain();
  const next = await openSession(chain, alice, { state: saved });
  const { total } = await referee(network, "alice", next);
  await session.sync();
  assert.equal(session.balance().total, total);
  assert.equal(chain.asked.filter((row) => row.route === "get_blocks.bin").length, 2, "only the new blocks, from two nodes");
  next.close();
});

type Bend = (answer: EpeeObject) => void;
/** A chain where one node changes its answers to one kind of question. */
const bent = (route: string, bend: Bend, nodes = 3) =>
  network.chain(nodes, async (node, asked, _, ask) => {
    const bytes = await ask();
    if (node !== 0 || asked !== route) return bytes;
    const answer = readEpee(bytes);
    bend(answer);
    return writeEpee(answer);
  });
const first = (value: unknown) => (value as EpeeObject[])[0]!;
const flip = (value: unknown, at = 0) => ((value as Uint8Array)[at]! ^= 1);

void test("one lying node among three is outvoted, and among two it stops everything", async () => {
  const honest = await referee(network, "alice", session);
  const lies: [string, Bend][] = [
    ["get_output_distribution.bin", (answer) => flip(first(answer.distributions).compressed_data, 900)],
    ["get_blocks.bin", (answer) => flip(first(answer.blocks).block, 20)],
    ["get_blocks.bin", (answer) => { answer.blocks = (answer.blocks as EpeeObject[]).slice(1); }],
    ["get_blocks.bin", (answer) => { for (const block of answer.blocks as EpeeObject[]) for (const tx of (block.txs ?? []) as EpeeObject[]) flip(tx.blob, 60); }],
    ["get_outs.bin", (answer) => { for (const output of answer.outs as EpeeObject[]) flip(output.mask); }],
    ["get_outs.bin", (answer) => { answer.outs = (answer.outs as EpeeObject[]).slice(1); }],
  ];
  for (const [route, bend] of lies) {
    const outvoted = await openSession(bent(route, bend), alice);
    await outvoted.sync();
    assert.deepEqual(outvoted.balance(), honest, route);
    await outvoted.prepare({ address: bob.address, amount: XMR / 4n });
    outvoted.close();
    const stuck = await openSession(bent(route, bend, 2), alice);
    await refuses((async () => { await stuck.sync(); await stuck.prepare({ address: bob.address, amount: XMR / 4n }); })(), "nodes_disagree");
    stuck.close();
  }
});

void test("nodes that all lie about a coin's place or its decoys get no signature that is worth anything", async () => {
  const everyone = (route: string, bend: Bend) =>
    network.chain(2, async (_, asked, __, ask) => {
      const bytes = await ask();
      if (asked !== route) return bytes;
      const answer = readEpee(bytes);
      bend(answer);
      return writeEpee(answer);
    });
  const liars = await openSession(everyone("get_outs.bin", (answer) => { for (const output of answer.outs as EpeeObject[]) output.key = first(answer.outs).key!; }), alice);
  await liars.sync();
  await refuses(liars.prepare({ address: bob.address, amount: XMR / 4n }), "bad_node");
  liars.close();
  const locked = await openSession(everyone("get_outs.bin", (answer) => { for (const output of answer.outs as EpeeObject[]) output.unlocked = false; }), alice);
  await locked.sync();
  await refuses(locked.prepare({ address: bob.address, amount: XMR / 4n }), "bad_node");
  locked.close();
  const moved = await openSession(everyone("get_output_distribution.bin", (answer) => { first(answer.distributions).base = 1n; }), alice);
  await moved.sync();
  await refuses(moved.prepare({ address: bob.address, amount: XMR / 4n }), "bad_node");
  moved.close();
});

void test("a payment bent anywhere is never more than was really paid", async () => {
  await session.sync();
  const before = JSON.stringify(session.state);
  await network.pay([{ address: alice.address, amount: Number(XMR) }]);
  await network.mine(1);
  await session.sync();
  const real = new Set(coinsOf(session.state).map((coin) => `${coin.key} ${coin.amount}`));
  let missed = 0;
  // All nodes send the same bent payment: an amount that isn't there, a broken extra field, another key, another kind.
  for (let at = 0; at < 400; at += 3) {
    const bend = network.chain(2, async (_, route, __, ask) => {
      const bytes = await ask();
      if (route !== "get_blocks.bin") return bytes;
      const answer = readEpee(bytes);
      for (const block of answer.blocks as EpeeObject[]) for (const tx of (block.txs ?? []) as EpeeObject[]) flip(tx.blob, (tx.blob as Uint8Array).length - 1 - at);
      return writeEpee(answer);
    });
    const next = await openSession(bend, alice, { state: readState(before) });
    await next.sync().then(
      () => {
        const found = coinsOf(next.state).map((coin) => `${coin.key} ${coin.amount}`);
        assert.ok(found.every((coin) => real.has(coin)), `byte ${at} from the end`);
        if (found.length < real.size) missed += 1;
      },
      (error: { code?: string }) => assert.equal(error.code, "bad_node"),
    );
    next.close();
  }
  assert.ok(missed > 3, `${missed} hid the payment`);
});

void test("nodes that are down, answer nonsense, or ask for a fortune", async () => {
  const broken = (what: () => Promise<Uint8Array>, count: number) => network.chain(3, (node, _, __, ask) => (node < count ? what() : ask()));
  const nonsense = [async () => new Uint8Array(), async () => new TextEncoder().encode("<html>busy</html>"), async () => Promise.reject(new Error("down"))];
  for (const what of nonsense) {
    const fine = await openSession(broken(what, 1), alice);
    await fine.sync();
    await fine.prepare({ address: bob.address, amount: XMR / 4n });
    fine.close();
    const stuck = await openSession(broken(what, 2), alice);
    await refuses(stuck.sync(), "nodes_disagree");
    stuck.close();
  }
  const greedy = (count: number) =>
    network.chain(3, async (node, route, _, ask) => {
      if (route !== "json_rpc" || node >= count) return ask();
      return new TextEncoder().encode(JSON.stringify({ result: { status: "OK", fees: [1e12, 1e12, 1e12, 1e12], quantization_mask: 10000 } }));
    });
  const honest = await session.prepare({ address: bob.address, amount: XMR / 4n });
  const one = await openSession(greedy(1), alice);
  await one.sync();
  // Two payments differ by a few bytes, and so do their fees.
  const { fee } = await one.prepare({ address: bob.address, amount: XMR / 4n });
  assert.ok(fee * 100n > honest.fee * 99n && fee * 100n < honest.fee * 101n, `${fee} instead of about ${honest.fee}`);
  one.close();
  const all = await openSession(greedy(3), alice);
  await all.sync();
  await refuses(all.prepare({ address: bob.address, amount: XMR / 4n }), "fee_too_high");
  all.close();
});

void test("after a network upgrade it stops with a code of its own, and keeps what it knew", async () => {
  await network.mine(1);
  const upgraded = network.chain(2, async (_, route, __, ask) => {
    const bytes = await ask();
    if (route !== "get_blocks.bin") return bytes;
    const answer = readEpee(bytes);
    const newest = (answer.blocks as EpeeObject[]).at(-1)!;
    (newest.block as Uint8Array)[0] = 17;
    return writeEpee(answer);
  });
  const saved = JSON.stringify(session.state);
  const next = await openSession(upgraded, alice, { state: readState(saved) });
  await refuses(next.sync(), "network_upgraded");
  assert.equal(JSON.stringify(next.state), saved);
  next.close();
});

void test("a damaged file never runs", async () => {
  const file = engineFile();
  for (const at of [0, 8, file.length >> 1, file.length - 1]) {
    const damaged = file.slice();
    damaged[at]! ^= 1;
    await refuses(Engine.start(damaged), "engine_damaged");
  }
  await refuses(Engine.start(file.slice(0, -1)), "engine_damaged");
  await refuses(Engine.start(new Uint8Array(new TextEncoder().encode("<html>not found</html>"))), "engine_damaged");
});

void test("keys of another wallet are refused", async () => {
  await refuses(openSession(network.chain(), { ...alice, address: bob.address }), "bad_key");
  await refuses(openSession(network.chain(), { ...alice, viewKey: bob.viewKey }), "bad_key");
});

