/**
 * Getting a payment ready before the wallet is open. What somebody claims about our money may be wrong in every way, and
 * what was arranged may be old by the time it is signed. Neither may ever decide what is paid.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Engine, MoneroSession, newState, readTransaction, type Claim, type Prepared, type TransactionProof } from "../src/index.ts";
import { unhex } from "../src/bytes.ts";
import { readEpee, type EpeeObject } from "../src/epee.ts";
import { coinsOf } from "../src/state.ts";
import { engineFile, HIGH_FEES, openSession, referee, refuses, send, XMR } from "./helpers.ts";
import { keyBytes, testKeys, TestNetwork, type TestKeys } from "./network.ts";

const alice = testKeys("alice claims");
const bob = testKeys("bob");
let network: TestNetwork;
const proofs = new Map<string, TransactionProof>();
let claims: Claim[] = [];

const toBob = (amount: bigint | null) => ({ address: bob.address, amount });
/** Pays each amount in a transaction of its own and claims it. */
async function paid(owner: TestKeys, ...amounts: bigint[]) {
  const ids: string[] = [];
  for (const amount of amounts) ids.push((await network.pay([{ address: owner.address, amount: Number(amount) }])).tx_hash);
  await network.mine(11);
  const reader = await openSession(network.chain(), owner);
  const found: Claim[] = [];
  for (const [i, txid] of ids.entries()) {
    const proof = await network.proof(txid);
    proofs.set(txid, proof);
    await reader.syncAt([proof]);
    const { key } = coinsOf(reader.state).find((coin) => coin.txid === txid)!;
    found.push({ txid, height: proof.height, amount: amounts[i]!.toString(), unlockBlock: null, unlockTime: null, key });
  }
  reader.close();
  return found;
}
const hints = (list: Claim[]) => ({ claims: list, proofs: async (ids: string[]) => ids.flatMap((id) => proofs.get(id) ?? []) });
async function start(chain = network.chain(), owner = alice, state = newState(1)) {
  return MoneroSession.start({ engine: await Engine.start(engineFile()), chain, network: "mainnet", address: owner.address, state, feeLimit: HIGH_FEES });
}
type Asked = ReturnType<TestNetwork["chain"]>["asked"];
const count = (asked: Asked, route: string) => asked.filter((row) => row.route === route).length;
const ringsOf = (payment: Prepared) => new Map(readTransaction(unhex(payment.transaction)).inputs.map((input) => [input.keyImage, input.ring.join()]));
/** Until the clock is set back. */
async function later(ms: number, work: () => Promise<void>) {
  const now = Date.now;
  Date.now = () => now() + ms;
  await work().finally(() => (Date.now = now));
}

before(async () => {
  network = await TestNetwork.start();
  await network.restore("alice", alice);
  await network.restore("bob", bob);
  claims = await paid(alice, 2n * XMR, 3n * XMR, 5n * XMR);
});
after(async () => network?.stop());

void test("a locked session gets everything ready, but can't read or sign", async () => {
  const chain = network.chain();
  const session = await start(chain);
  await session.look(hints(claims));
  assert.equal(await session.arrange(toBob(4n * XMR)), false, "the coin has to be read with the keys first");
  assert.ok(count(chain.asked, "get_outs.bin") > 0, "its decoys are here already");
  assert.equal(count(chain.asked, "is_key_image_spent") + count(chain.asked, "get_blocks.bin"), 0);
  await refuses(session.prepare(toBob(4n * XMR)), "bad_key");
  await refuses(session.readClaims(1), "bad_key");
  assert.deepEqual([session.state.coins, session.state.early], [[], []]);

  const before = count(chain.asked, "get_outs.bin");
  session.unlock(keyBytes(alice), 0);
  const payment = await session.prepare(toBob(4n * XMR));
  assert.equal(count(chain.asked, "get_outs.bin"), before, "no decoy is asked for twice");
  assert.equal(payment.amount + payment.change + payment.fee, 5n * XMR);
  assert.equal(session.state.coins.length, 1, "only the coin it needed was looked into");
  assert.equal(session.claimed, 2);
  assert.equal((await fetch(`${network.node}/send_raw_transaction`, { method: "POST", body: JSON.stringify({ tx_as_hex: payment.transaction, do_not_relay: true }) }).then((answer) => answer.json()) as { status: string }).status, "OK");
  await network.dropPool();
  await session.readClaims(10);
  assert.equal(session.balance().total, 10n * XMR);
  assert.equal(session.missing, 0);
  session.close();
});

void test("what is claimed never counts, only what is there", async () => {
  const [two, three, five] = claims as [Claim, Claim, Claim];
  const stranger = (await paid(bob, XMR))[0]!;
  const lies: [string, Claim[], bigint, bigint][] = [
    // Name, claims, what to pay, and what the coins it then spends hold.
    ["it holds more", [{ ...two, amount: (100n * XMR).toString() }, five], 4n * XMR, 5n * XMR],
    ["it holds less", [{ ...five, amount: "1" }, two], XMR, 2n * XMR],
    ["it is somebody else's", [{ ...stranger, amount: (50n * XMR).toString() }, five], 4n * XMR, 5n * XMR],
    ["there is no such transaction", [{ ...five, txid: "ab".repeat(32) }, three], 2n * XMR, 3n * XMR],
    ["it is in another block", [{ ...five, height: two.height }, three], 2n * XMR, 3n * XMR],
    ["it has another key", [{ ...five, key: three.key }], 4n * XMR, 5n * XMR],
    ["its key is nonsense", [{ ...five, key: "00".repeat(32) }], 4n * XMR, 5n * XMR],
    ["it is claimed twice", [five, { ...five }, two], 6n * XMR, 7n * XMR],
    ["it is locked for years", [{ ...two, unlockTime: 4e9 }, three], 2n * XMR, 3n * XMR],
    ["the amount isn't known", [{ ...two, amount: null }], XMR, 2n * XMR],
  ];
  for (const [what, list, amount, held] of lies) {
    const session = await start();
    await session.look(hints(list));
    assert.equal(await session.arrange(toBob(amount)), false, what);
    session.unlock(keyBytes(alice), 0);
    const payment = await session.prepare(toBob(amount));
    assert.equal(payment.amount, amount, what);
    assert.equal(payment.amount + payment.change + payment.fee, held, what);
    session.close();
  }
  const session = await start();
  await session.look(hints([{ ...stranger, amount: (50n * XMR).toString() }, { ...five, txid: "ab".repeat(32) }]));
  await session.arrange(toBob(XMR));
  session.unlock(keyBytes(alice), 0);
  await refuses(session.prepare(toBob(XMR)), "not_enough");
  assert.equal(session.balance().total, 0n);
  assert.equal(session.missing, 1, "somebody else's payment was read and holds nothing; the other one can't be had");
  session.close();
});

void test("what was arranged is used once, for that payment, for a minute, and on that chain", async () => {
  const chain = network.chain();
  const session = await openSession(chain, alice);
  await session.syncAt([...proofs.values()]);
  /** Whether making this payment asks nodes about its coins. */
  const looks = async (request: Parameters<typeof session.prepare>[0]) => {
    const before = count(chain.asked, "is_key_image_spent");
    const payment = await session.prepare(request);
    return { asked: count(chain.asked, "is_key_image_spent") > before, payment };
  };
  const request = toBob(XMR);
  assert.equal(await session.arrange(request), true);
  const first = await looks(request);
  assert.equal(first.asked, false);
  const again = await looks(request);
  assert.equal(again.asked, true, "the second time it looks anew");
  assert.deepEqual(ringsOf(again.payment), ringsOf(first.payment), "other decoys for the same payment would show nodes the coin");
  assert.notEqual(again.payment.id, first.payment.id);

  for (const other of [toBob(XMR + 1n), { address: alice.address, amount: XMR }]) {
    await session.arrange(request);
    const { asked, payment } = await looks(other);
    assert.equal(asked, true);
    assert.equal(payment.address, other.address);
    assert.equal(payment.amount, other.amount);
    const before = ringsOf(first.payment);
    const shared = [...ringsOf(payment)].filter(([image]) => before.has(image));
    assert.ok(shared.length);
    for (const [image, ring] of shared) assert.equal(ring, before.get(image), "the same coin keeps its decoys, whatever is paid");
  }

  await session.arrange(request);
  const inUse = new Set(first.payment.keyImages);
  const apart = await looks({ ...request, inUse });
  assert.equal(apart.asked, true, "a coin that is in use by now isn't taken");
  assert.ok(!apart.payment.keyImages.some((image) => inUse.has(image)));

  await session.arrange(request);
  await later(61_000, async () => assert.equal((await looks(request)).asked, true, "a minute later it is old"));

  await session.arrange(request);
  await network.mine(1);
  assert.equal(session.isArranged(request), true, "nobody told it of the new block");
  await session.look();
  assert.equal(session.isArranged(request), false);
  assert.equal((await looks(request)).asked, true);
  session.close();
});

void test("a coin that is worth more than the amount but not the fee doesn't hide money nobody read yet", async () => {
  const owner = testKeys("small leftover");
  await network.restore("small leftover", owner);
  await paid(owner, XMR);
  const session = await openSession(network.chain(), owner);
  await session.sync();
  const { fee } = await session.prepare(toBob(1000n));
  // Leaves only four fifths of a fee.
  await send(network, await session.prepare(toBob(XMR - fee - (fee * 4n) / 5n)));
  await network.mine(11);
  await session.sync();
  const { state } = session;
  assert.ok(session.balance().spendable > 1000n && session.balance().spendable < fee);
  session.close();

  await paid(owner, 2n * XMR); // Nobody tells of it.
  for (const isReady of [false, true]) {
    const later = await start(network.chain(), owner, structuredClone(state));
    await later.look();
    if (isReady) assert.equal(await later.arrange(toBob(1000n)), false, "reading takes the keys");
    later.unlock(keyBytes(owner), 0);
    assert.equal((await later.prepare(toBob(1000n))).amount, 1000n);
    later.close();
  }
});

void test("two devices with claims pay at once: the network takes one", async () => {
  const owner = testKeys("two devices");
  await network.restore("two devices", owner);
  const mine = await paid(owner, 2n * XMR);
  const devices = [await start(network.chain(), owner), await start(network.chain(), owner)];
  for (const device of devices) {
    await device.look(hints(mine));
    await device.arrange(toBob(XMR));
    device.unlock(keyBytes(owner), 0);
  }
  const [first, second] = await Promise.all(devices.map((device) => device.prepare(toBob(XMR))));
  assert.deepEqual(first!.keyImages, second!.keyImages);
  await send(network, first!);
  assert.equal((await network.send(second!.transaction)).double_spend, true);
  await refuses(devices[1]!.prepare(toBob(XMR)), "already_spent");
  await network.mine(11);

  // Later a third one still hears of the coin, but not that it is gone.
  const third = await start(network.chain(3), owner);
  await third.look(hints(mine));
  await third.arrange(toBob(XMR));
  third.unlock(keyBytes(owner), 0);
  await refuses(third.prepare(toBob(XMR)), "not_enough");
  assert.equal(third.balance().total, 0n);
  // Reading its change first and the coin after it comes to the same.
  proofs.set(first!.id, await network.proof(first!.id));
  const change: Claim = { txid: first!.id, height: proofs.get(first!.id)!.height, amount: null, unlockBlock: null, unlockTime: null };
  const fourth = await start(network.chain(), owner);
  await fourth.look(hints([...mine, change]));
  fourth.unlock(keyBytes(owner), 0);
  await fourth.readClaims(new Set([change.txid]));
  await fourth.readClaims(5);
  assert.equal(fourth.balance().total, first!.change);
  assert.equal((await referee(network, "two devices", fourth)).total, first!.change);
  for (const device of [...devices, third, fourth]) device.close();
});

void test("a claimed payment whose block was taken back brings nothing until it is in another one", async () => {
  const owner = testKeys("claimed and gone");
  await network.restore("gone", owner);
  const mine = await paid(owner, XMR);
  const lost = proofs.get(mine[0]!.txid)!;
  const session = await start(network.chain(), owner);
  await session.look(hints(mine));
  await session.arrange(toBob(XMR / 2n));
  const raw = await network.transaction(lost.txid);
  await network.takeBack(12);
  await network.dropPool();
  await network.mine(14);
  // The keys come after the switch, and nobody looked again: the proof is still asked about.
  session.unlock(keyBytes(owner), 0);
  await refuses(session.prepare(toBob(XMR / 2n)), "not_enough");
  assert.deepEqual(session.state.coins, []);

  assert.equal((await network.send(raw!.as_hex || raw!.pruned_as_hex + raw!.prunable_as_hex)).status, "OK");
  await network.mine(11);
  const moved = await network.proof(lost.txid);
  proofs.set(lost.txid, moved);
  await session.look(hints([{ ...mine[0]!, height: moved.height }]));
  const payment = await session.prepare(toBob(XMR / 2n));
  await send(network, payment);
  await network.mine(1);
  assert.equal((await referee(network, "gone", session)).total, payment.change);
  session.close();
});

void test("a hostile node can't use the early questions: a coin that isn't where it was said gets no signature", async () => {
  // The number of outputs before the transaction has no proof. Early questions go by it too.
  const [five] = claims.slice(2) as [Claim];
  const proof = proofs.get(five.txid)!;
  const session = await start();
  await session.look({ claims: [five], proofs: async () => [{ ...proof, before: proof.before + 1 }] });
  await session.arrange(toBob(XMR));
  session.unlock(keyBytes(alice), 0);
  await assert.rejects(session.prepare(toBob(XMR)));
  session.close();

  // Nodes that answer differently for early questions are outvoted or stop it, as ever.
  let bent = false;
  const chain = network.chain(3, async (node, route, body, ask) => {
    const answer = await ask();
    if (route !== "get_outs.bin" || node) return answer;
    bent = true;
    const outs = (readEpee(answer) as EpeeObject).outs as EpeeObject[];
    const key = outs[0]!.key as Uint8Array;
    const at = answer.findIndex((_, i) => key.every((byte, j) => answer[i + j] === byte));
    answer[at]! ^= 1;
    return answer;
  });
  const other = await start(chain);
  await other.look(hints(claims));
  await other.arrange(toBob(XMR));
  other.unlock(keyBytes(alice), 0);
  const payment = await other.prepare(toBob(XMR));
  assert.ok(bent);
  await send(network, payment);
  await network.mine(1);
  assert.equal((await referee(network, "alice", other)).total, 10n * XMR - payment.amount - payment.fee);
  other.close();
});

void test("everything is sent, with claims that turn out wrong among them", async () => {
  const owner = testKeys("sends all");
  await network.restore("sends all", owner);
  const mine = await paid(owner, XMR, 2n * XMR, 3n * XMR);
  const session = await start(network.chain(), owner);
  await session.look(hints([...mine, { ...mine[0]!, txid: "cd".repeat(32), amount: (9n * XMR).toString() }]));
  await session.arrange(toBob(null));
  session.unlock(keyBytes(owner), 0);
  const payment = await session.prepare(toBob(null));
  assert.equal(payment.amount + payment.fee, 6n * XMR);
  await send(network, payment);
  await network.mine(1);
  assert.equal((await referee(network, "sends all", session)).total, 0n);
  session.close();
});
