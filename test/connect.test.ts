/** `connect` with nodes that lag, lie or are gone, and the example, which pays with it. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sendMonero } from "../examples/send.ts";
import { connect } from "../src/index.ts";
import type { MoneroNode } from "../src/index.ts";
import { HIGH_FEES, refuses, XMR } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

const NODES = ["http://one.example", "http://two.example/", "http://three.example"];
const hashOf = (height: number, branch = "a") => `${branch}${height.toString(16)}`.padEnd(64, "0");

interface Node {
  height: number;
  /** From this block on, the node has another chain. */
  splits?: number;
  time?: number;
  answer?(): Response;
}

/** `fetch` for made-up nodes that only know block headers. */
function nodes(...all: Node[]): typeof fetch {
  return async (url, init) => {
    const node = all[NODES.findIndex((one) => String(url).startsWith(one.replace(/\/$/, "")))]!;
    assert.match(String(url), /example\/json_rpc$/);
    if (node.answer) return node.answer();
    const { params } = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as { params?: { height: number } };
    const height = params?.height ?? node.height;
    if (height > node.height) return Response.json({ error: { message: "too high" } });
    return Response.json({ result: { block_header: { height, hash: hashOf(height, height >= (node.splits ?? Infinity) ? "b" : "a"), timestamp: node.time ?? 1000 + height } } });
  };
}
const tipOf = (...all: Node[]) => connect(NODES.slice(0, all.length), { fetch: nodes(...all) }).tip();
const named = async (tip: Promise<{ height: number; hash: string; nodes: MoneroNode[] }>) => { const { height, hash, nodes: found } = await tip; return [height, hash, found.length]; };

void test("the newest block is one that two nodes have", async () => {
  assert.deepEqual(await named(tipOf({ height: 90 }, { height: 90 }, { height: 90 })), [90, hashOf(90), 3]);
  // One lags; one claims a longer chain; one is on another branch.
  assert.deepEqual(await named(tipOf({ height: 90 }, { height: 90 }, { height: 50 })), [90, hashOf(90), 2]);
  assert.deepEqual(await named(tipOf({ height: 90 }, { height: 90 }, { height: 9000 })), [90, hashOf(90), 3]);
  assert.deepEqual(await named(tipOf({ height: 90, splits: 80 }, { height: 90 }, { height: 90 })), [90, hashOf(90), 2]);
  // Two miners found a block at once: the one before settles it.
  assert.deepEqual(await named(tipOf({ height: 90, splits: 90 }, { height: 90 })), [89, hashOf(89), 2]);
  await refuses(tipOf({ height: 90, splits: 50 }, { height: 90 }), "nodes_disagree");
  await refuses(tipOf({ height: 90, time: 5 }, { height: 90 }), "nodes_disagree");
});

void test("nodes that send nonsense, too much or nothing don't count", async () => {
  const bad: (() => Response)[] = [
    () => new Response("nonsense"), () => new Response("null"), () => Response.json({ result: { block_header: { height: -1, hash: hashOf(1), timestamp: 1 } } }),
    () => Response.json({ result: { block_header: { height: 90, hash: "A".repeat(64), timestamp: 1 } } }), () => new Response("", { status: 500 }),
    () => { throw new TypeError("offline"); }, () => new Response(new Uint8Array(41_000_000)),
  ];
  for (const answer of bad) {
    assert.deepEqual(await named(tipOf({ height: 90 }, { height: 90, answer }, { height: 90 })), [90, hashOf(90), 2]);
    await refuses(tipOf({ height: 90 }, { height: 90, answer }), "nodes_disagree");
  }
});

void test("earlier blocks, as two nodes tell them", async () => {
  const chain = connect(NODES, { fetch: nodes({ height: 90 }, { height: 90, splits: 40 }, { height: 90 }) });
  assert.equal(await chain.hash(50), hashOf(50));
  assert.deepEqual(await chain.inChain([{ height: 30, hash: hashOf(30) }, { height: 50, hash: hashOf(50, "b") }, { height: 60, hash: hashOf(60) }]), [true, false, true]);
  await refuses(chain.hash(91), "nodes_disagree");
});

void test("a node gets two questions at a time, and another try when it is busy", async () => {
  let [open, most, refused] = [0, 0, 0];
  const answer = nodes({ height: 90 });
  const busy: typeof fetch = async (...question) => {
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open -= 1;
    if (refused < 2) throw ((refused += 1), new TypeError("connection refused"));
    return answer(...question);
  };
  const chain = connect([NODES[0]!], { votes: 1, fetch: busy });
  const heights = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.deepEqual(await Promise.all(heights.map((height) => chain.hash(height))), heights.map((height) => hashOf(height)));
  assert.deepEqual([open, most, refused], [0, 2, 2]);
  // One that stays away is given up on, and doesn't block the questions after it.
  const gone = connect([NODES[0]!], { votes: 1, fetch: async () => { throw new TypeError("offline"); } });
  await Promise.all([1, 2, 3, 4].map((height) => refuses(gone.hash(height), "nodes_disagree")));
});

void test("one node alone counts only when that is said", () => {
  assert.throws(() => connect([NODES[0]!]), RangeError);
  assert.throws(() => connect([NODES[1]!, "http://two.example"]), RangeError);
  assert.throws(() => connect(NODES, { votes: 0 }), RangeError);
  assert.equal(connect([NODES[0]!], { votes: 1 }).votes, 1);
});

let network: TestNetwork;
before(async () => { network = await TestNetwork.start(); });
after(async () => network?.stop());

void test("the example pays, and has saved the payment before it is sent", async () => {
  const [alice, bob] = [testKeys("example alice"), testKeys("example bob")];
  const fromBlock = await network.height();
  await network.pay([{ address: alice.address, amount: Number(5n * XMR) }]);
  await network.mine(11);
  let saved = "";
  // One real node under two names.
  const payment = await sendMonero({
    network: "mainnet", nodes: [network.node, network.node.replace("127.0.0.1", "localhost")], spendKey: alice.spendKey, viewKey: alice.viewKey, address: alice.address,
    fromBlock, to: bob.address, amount: 2n * XMR, feeLimit: HIGH_FEES,
    save: async ({ transaction, id }) => { assert.equal(await network.transaction(id), null); saved = transaction; },
  });
  assert.equal(saved, payment.transaction);
  await network.mine(1);
  await network.restore("example bob", bob);
  assert.equal((await network.call<{ balance: number }>("get_balance")).balance, Number(2n * XMR));
});
