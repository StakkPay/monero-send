/** What a node can learn about which coin is spent, from what it is asked and by lying about it. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { unhex } from "../src/bytes.ts";
import { Engine } from "../src/engine.ts";
import { readEpee, writeEpee, type EpeeObject } from "../src/epee.ts";
import { coinsOf } from "../src/state.ts";
import { MoneroSession, type DecoyMemory, type DecoySeed } from "../src/session.ts";
import { readTransaction } from "../src/transaction.ts";
import { engineFile, HIGH_FEES, openSession, XMR } from "./helpers.ts";
import { keyBytes, testKeys, TestNetwork } from "./network.ts";

const bob = testKeys("bob");
let network: TestNetwork;
const session = async (name: string, change?: Parameters<TestNetwork["chain"]>[1], nodes = 2) => {
  const keys = testKeys(name);
  await network.pay([{ address: keys.address, amount: Number(5n * XMR) }]);
  await network.mine(11);
  const opened = await openSession(network.chain(nodes, change), keys);
  await opened.sync();
  return { opened, coin: coinsOf(opened.state)[0]!.globalIndex };
};
const asked = (body: Uint8Array) => (readEpee(body).outputs as EpeeObject[]).map((row) => String(row.index));

before(async () => {
  network = await TestNetwork.start();
});
after(async () => network?.stop());

void test("a changed amount doesn't tell nodes which coin is spent", async () => {
  const questions: string[][] = [];
  const { opened, coin } = await session("changes its mind", (node, route, body, ask) => {
    if (node === 0 && route === "get_outs.bin") questions.push(asked(body));
    return ask();
  });
  const rings: string[][] = [];
  for (const amount of [1n, 2n, 3n, 4n]) {
    questions.length = 0;
    assert.ok(await opened.arrange({ address: bob.address, amount: amount * XMR }));
    if (questions.length) rings.push(questions[0]!);
  }
  const common = rings.reduce((left, ring) => left.filter((index) => ring.includes(index)));
  opened.close();
  assert.ok(common.includes(coin));
  console.log(`groups asked for: ${rings.length}; in all of them: ${common.length} of 16`);
  assert.equal(common.length, 16);
});

/** A memory as it should be: the first seed of a coin wins. */
function memory(): DecoyMemory {
  const known = new Map<string, DecoySeed>();
  return {
    keep: async (fresh) => {
      for (const [index, seed] of fresh) if (!known.has(index)) known.set(index, seed);
      return new Map([...fresh.keys()].map((index) => [index, known.get(index)!]));
    },
  };
}

void test("neither new blocks, a closed dialog nor a failed attempt show another group", async () => {
  const keys = testKeys("comes back");
  await network.pay([{ address: keys.address, amount: Number(5n * XMR) }]);
  await network.mine(11);
  const questions: string[][] = [];
  let fails = false;
  const chain = network.chain(2, async (node, route, body, ask) => {
    if (route !== "get_outs.bin") return ask();
    if (node === 0) questions.push(asked(body));
    if (fails) throw new Error("gone");
    return ask();
  });
  const decoys = memory();
  const visit = async () => {
    const opened = await openSession(chain, keys, { decoys });
    await opened.sync();
    return opened;
  };
  // The nodes go away after they were asked.
  fails = true;
  const first = await visit();
  await assert.rejects(first.arrange({ address: bob.address, amount: XMR }));
  fails = false;
  assert.ok(await first.arrange({ address: bob.address, amount: 2n * XMR }));
  // Many new outputs, which would be decoys of their own.
  await network.mine(30);
  await first.sync();
  assert.ok(await first.arrange({ address: keys.address, amount: 3n * XMR }));
  first.close();
  // Another session: the dialog was closed, or the page loaded again.
  const second = await visit();
  const { keyImages } = await second.prepare({ address: bob.address, amount: null });
  second.close();
  assert.equal(keyImages.length, 1);
  assert.ok(questions.length >= 3, `${questions.length} questions`);
  // Each time the same ones, or a part of them.
  const [whole] = [...questions].sort((a, b) => b.length - a.length);
  const all = new Set(questions.flat());
  assert.ok(questions.filter((question) => question.length >= 16).every((question) => question.join() === whole!.join()) && all.size < 24, questions.map((question) => question.join()).join("\n"));
});

void test("decoys asked for before the wallet is open stay the same after new blocks", async () => {
  const keys = testKeys("slow passkey");
  await network.pay([{ address: keys.address, amount: Number(5n * XMR) }]);
  await network.mine(11);
  const scout = await openSession(network.chain(), keys);
  await scout.sync();
  const { state } = scout;
  scout.close();
  const questions: string[][] = [];
  const chain = network.chain(2, (node, route, body, ask) => {
    if (node === 0 && route === "get_outs.bin") questions.push(asked(body));
    return ask();
  });
  const session = MoneroSession.start({ engine: await Engine.start(engineFile()), chain, network: "mainnet", address: keys.address, state, feeLimit: HIGH_FEES });
  await session.look();
  assert.ok(await session.arrange({ address: bob.address, amount: XMR }));
  const before = questions.length;
  await network.mine(20);
  session.unlock(keyBytes(keys), 0);
  await session.sync();
  await session.prepare({ address: bob.address, amount: XMR });
  session.close();
  assert.ok(before > 0);
  assert.equal(questions.length, before);
});

void test("one node can't change which decoys are used by calling them locked", async () => {
  const seen: string[][] = [];
  /** Asked for first, and not locked in truth. On so young a chain some really are. */
  let good: string[] = [];
  const { opened, coin } = await session("lied to", async (node, route, body, ask) => {
    const answer = await ask();
    if (node !== 0 || route !== "get_outs.bin") return answer;
    seen.push(asked(body));
    if (seen.length > 1) return answer;
    const told = readEpee(answer);
    good = seen[0]!.filter((_, i) => (told.outs as EpeeObject[])[i]!.unlocked === true);
    // Everything but the real coin, so that the payment goes on: an honest second node says otherwise.
    (told.outs as EpeeObject[]).forEach((row, i) => (row.unlocked = seen[0]![i] === coin));
    return writeEpee(told);
  }, 3);
  const { transaction } = await opened.prepare({ address: bob.address, amount: XMR });
  opened.close();
  const ring = readTransaction(unhex(transaction)).inputs[0]!.ring.map(String);
  assert.ok(good.length > 8, `${good.length} good ones`);
  assert.deepEqual(good.filter((index) => !ring.includes(index)), []);
});

void test("one node can't find the real coin by calling it locked", async () => {
  let real = 0;
  const { opened, coin } = await session("called locked", async (node, route, body, ask) => {
    const answer = await ask();
    if (node !== 0 || route !== "get_outs.bin") return answer;
    const told = readEpee(answer);
    const outs = told.outs as EpeeObject[];
    asked(body).forEach((index, i) => {
      if (index === coin) (outs[i]!.unlocked = false), (real += 1);
    });
    return writeEpee(told);
  }, 3);
  // Calling a decoy locked replaces it; calling the real one locked must not look any different.
  const outcome = await opened.prepare({ address: bob.address, amount: XMR }).then(() => "made", (error: { code: string }) => error.code);
  opened.close();
  assert.ok(real > 0);
  assert.equal(outcome, "made");
});
