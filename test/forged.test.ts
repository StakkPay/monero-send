/**
 * An engine that lies: transactions that are sound in themselves (every output can be opened by somebody, the amounts add
 * up, the key belongs to the payment) but don't do what was asked. Only the ring signatures and the range proof are left
 * as they were, because the last check doesn't look at them: a real lying engine would make good ones.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readAddress, type Address } from "../src/address.ts";
import { hex, join, littleEndian, unhex, varint, xor } from "../src/bytes.ts";
import { checkTransaction, type Wanted } from "../src/check.ts";
import { commit, G, H, hashToScalar, outputSecrets, paymentIdPad, readScalar, scalarBytes, sharedPoint, type Point } from "../src/curve.ts";
import { readTransaction } from "../src/transaction.ts";
import { HIGH_FEES } from "./helpers.ts";
import { encodeAddress, testKeys } from "./network.ts";

interface Recorded { what: string; transaction: string; wanted: Omit<Wanted, "amount"> & { amount: string | null } }
const recorded = (JSON.parse(readFileSync(new URL("transactions.json", import.meta.url), "utf8")) as Recorded[]).filter((row) => row.wanted.amount !== null).map((row) => ({ ...row, wanted: { ...row.wanted, viewKey: unhex(String(row.wanted.viewKey)) } }));

interface Paid { to: Address; amount: bigint; /** What the hidden amount says, if not the truth. */ says?: bigint; tag?: number; mask?: bigint; shared?: Uint8Array; place?: number; key?: Point }
interface Plan {
  outputs: Paid[];
  fee: bigint;
  r: bigint;
  publicKey?: Point;
  paymentId?: Uint8Array;
  unlock?: Uint8Array;
  extra?: (publicKey: Uint8Array, id: Uint8Array) => Uint8Array;
  /** Changes the finished bytes of the list of inputs. */
  inputs?: (bytes: Uint8Array) => Uint8Array;
  feeBytes?: Uint8Array;
  off?: bigint;
}

function build(row: Recorded, plan: Plan, recipient: Address) {
  const old = unhex(row.transaction);
  const read = readTransaction(old);
  const list = join(varint(read.inputs.length), ...read.inputs.map(({ ring, keyImage }) => join([2, 0, 16], ...ring.map((at, i) => varint(at - (i ? ring[i - 1]! : 0n))), unhex(keyImage))));
  const publicKey = plan.publicKey ?? (recipient.kind === "subaddress" ? recipient.spend : G).multiply(plan.r);
  const made = plan.outputs.map((paid, i) => {
    // To anyone but the change's owner the secret is r·V; for ours it is the same as v·R, because R is told.
    const shared = paid.shared ?? sharedPoint(plan.r, paid.to.view);
    const secrets = outputSecrets(shared, paid.place ?? i);
    const mask = paid.mask ?? secrets.mask;
    return { key: paid.key ?? G.multiply(secrets.scalar).add(paid.to.spend), tag: paid.tag ?? secrets.viewTag, mask, hidden: xor(littleEndian(paid.says ?? paid.amount, 8), secrets.amountPad), commitment: commit(mask, paid.amount) };
  });
  const id = xor(plan.paymentId ?? recipient.paymentId ?? new Uint8Array(8), paymentIdPad(sharedPoint(plan.r, recipient.view)));
  const extra = (plan.extra ?? ((key, hidden) => join([1], key, [2, 9, 1], hidden)))(publicKey.toBytes(), id);
  const prefix = join(varint(2), plan.unlock ?? varint(0), (plan.inputs ?? ((bytes) => bytes))(list), varint(made.length), ...made.map((out) => join([0, 3], out.key.toBytes(), [out.tag])), varint(extra.length), extra);
  const base = join([6], plan.feeBytes ?? varint(plan.fee), ...made.map((out) => out.hidden), ...made.map((out) => out.commitment.toBytes()));
  // All the inputs' hidden amounts but the last are free; the last makes the sum right.
  const free = read.inputs.slice(1).map((_, i) => G.multiply(BigInt(i + 5)));
  const sum = made.reduce((total, out) => total.add(out.commitment), H.multiply(plan.fee + (plan.off ?? 0n)));
  const last = free.reduce((total, point) => total.subtract(point), sum);
  const proofs = old.subarray(old.length - read.inputs.length * 32 - read.inputs.length * 18 * 32 - 14 * 32 - 2 - 6 * 32 - 1, old.length - read.inputs.length * 32);
  return join(prefix, base, proofs, ...[...free, last].map((point) => point.toBytes()));
}

const scalar = (seed: string) => hashToScalar(new TextEncoder().encode(seed));
const thief = readAddress(testKeys("thief").address, "mainnet");

void test("a sound transaction that does something else is refused", () => {
  for (const row of recorded) {
    const wanted: Wanted = { ...row.wanted, amount: BigInt(row.wanted.amount!), feeLimit: HIGH_FEES };
    const recipient = readAddress(wanted.address, wanted.network);
    const own = readAddress(wanted.ownAddress, wanted.network);
    const total = wanted.coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
    const fee = readTransaction(unhex(row.transaction)).fee;
    const amount = wanted.amount!;
    const change = total - amount - fee;
    const r = scalar(`${row.what} r`);
    const R = (recipient.kind === "subaddress" ? recipient.spend : G).multiply(r);
    // Ours: v·R, since with a subaddress recipient R isn't r·G.
    const ours = sharedPoint(readScalar(wanted.viewKey), R);
    const pay: Paid = { to: recipient, amount };
    const back: Paid = { to: own, amount: change, shared: ours };
    const honest: Plan = { outputs: [pay, back], fee, r };
    const verdict = (plan: Partial<Plan>) => checkTransaction(build(row, { ...honest, ...plan }, recipient), hex(scalarBytes(r)), wanted);

    // The forger works: what was asked for passes, in either order. Otherwise the refusals below would prove nothing.
    for (const outputs of [[pay, back], [back, pay]]) {
      const checked = verdict({ outputs });
      assert.deepEqual([checked.amount, checked.change, checked.fee], [amount, change, fee]);
    }

    const self = hex(recipient.spend.toBytes()) === hex(own.spend.toBytes());
    const toThief = { to: thief };
    const subOfOurs = { ...own, spend: own.spend.add(G) };
    const wrong: Record<string, Partial<Plan>> = {
      "all to a thief": { outputs: [{ ...pay, ...toThief }, back] },
      "the change to a thief": { outputs: [pay, { ...toThief, amount: change }] },
      "a thief's output, told as the recipient's": { outputs: [{ ...pay, key: thief.spend }, back] },
      "the recipient gets a piconero less, we more": { outputs: [{ ...pay, amount: amount - 1n }, { ...back, amount: change + 1n }] },
      "the recipient gets a piconero more": { outputs: [{ ...pay, amount: amount + 1n }, { ...back, amount: change - 1n }] },
      "a third output to a thief": { outputs: [pay, { ...back, amount: change - 5n }, { ...toThief, amount: 5n }] },
      "a third output of nothing": { outputs: [pay, back, { ...toThief, amount: 0n }] },
      "no change": { outputs: [pay], fee: fee + change },
      "less change than is left": { outputs: [pay, { ...back, amount: change - 1n }] },
      "less change, and the sums forced to fit": { outputs: [pay, { ...back, amount: change - 1n }], off: 1n },
      "more change than there is": { outputs: [pay, { ...back, amount: change + 1n }], off: -1n },
      "the change told larger than it is": { outputs: [pay, { ...back, amount: change - 7n, says: change }], off: 7n },
      "the recipient's amount told larger than it is": { outputs: [{ ...pay, amount: amount - 7n, says: amount }, { ...back, amount: change + 7n }] },
      "a blinding factor the recipient can't work out": { outputs: [{ ...pay, mask: 12345n }, back] },
      "a blinding factor we can't work out": { outputs: [pay, { ...back, mask: 12345n }] },
      "a view tag that hides the payment": { outputs: [{ ...pay, tag: outputSecrets(sharedPoint(r, recipient.view), 0).viewTag ^ 1 }, back] },
      "keys made for another place": { outputs: [{ ...pay, place: 1 }, back] },
      "keys made for places nobody looks at": { outputs: [{ ...pay, place: 7 }, { ...back, place: 8 }] },
      "change to an address of ours nobody watches": { outputs: [pay, { ...back, to: subOfOurs }] },
      "a lock": { unlock: varint(4_000_000) },
      "a lock by time": { unlock: varint(2n ** 63n) },
      "a payment ID": { paymentId: Uint8Array.of(9, 9, 9, 9, 9, 9, 9, 9) },
      "no payment ID": { extra: (key) => join([1], key) },
      "a second public key": { extra: (key, id) => join([1], key, [2, 9, 1], id, [1], thief.spend.toBytes()) },
      "more public keys": { extra: (key, id) => join([1], key, [2, 9, 1], id, [4, 2], thief.spend.toBytes(), thief.view.toBytes()) },
      "public keys before it": { extra: (key, id) => join([1], thief.spend.toBytes(), [1], key, [2, 9, 1], id) },
      "padding": { extra: (key, id) => join([1], key, [2, 9, 1], id, [0, 0]) },
      "another public key": { publicKey: G.multiply(r + 1n) },
      "the key of an ordinary payment for a subaddress, or the other way round": { publicKey: recipient.kind === "subaddress" ? G.multiply(r) : recipient.spend.multiply(r) },
      "a fee written longer than needed": { feeBytes: (() => { const long = varint(fee); long[long.length - 1]! |= 0x80; return join(long, [0]); })() },
      "a lock of nothing, written longer than needed": { unlock: Uint8Array.of(0x80, 0) },
      "another key image": { inputs: (bytes) => { const copy = bytes.slice(); copy[copy.length - 1]! ^= 1; return copy; } },
    };
    if (self) delete wrong["the recipient gets a piconero less, we more"], delete wrong["the recipient gets a piconero more"];
    for (const [what, plan] of Object.entries(wrong)) assert.throws(() => verdict(plan), { code: "check_failed" }, `${row.what}: ${what}`);
    if (self) assert.throws(() => verdict({ outputs: [{ ...pay, amount: amount - 1n }, { ...back, amount: change + 1n }] }), { code: "check_failed" });
  }
});

void test("random sound transactions: only the one that was asked for passes", () => {
  const row = recorded[0]!;
  const wanted: Wanted = { ...row.wanted, amount: BigInt(row.wanted.amount!), feeLimit: HIGH_FEES };
  const recipient = readAddress(wanted.address, "mainnet");
  const own = readAddress(wanted.ownAddress, "mainnet");
  const total = wanted.coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
  const people = [recipient, own, thief, readAddress(encodeAddress(18, thief.spend.toBytes(), recipient.view.toBytes()), "mainnet"), readAddress(encodeAddress(18, recipient.spend.toBytes(), thief.view.toBytes()), "mainnet")];
  let passed = 0;
  for (let run = 0; run < 150; run += 1) {
    const dice = (of: number, what: string) => Number(scalar(`${run} ${what}`) % BigInt(of));
    const r = scalar(`${run}`);
    const fee = 1_000_000n + BigInt(dice(10 ** 9, "fee"));
    const first = [wanted.amount!, wanted.amount! + 1n, total - wanted.amount! - fee, BigInt(dice(10 ** 11, "amount"))][dice(4, "which")]!;
    const [a, b] = [people[dice(5, "a")]!, people[dice(5, "b")]!];
    const bytes = build(row, { outputs: [{ to: a, amount: first }, { to: b, amount: total - fee - first }], fee, r }, recipient);
    const right = (a === recipient && b === own && first === wanted.amount) || (a === own && b === recipient && total - fee - first === wanted.amount);
    if (right) {
      assert.equal(checkTransaction(bytes, hex(scalarBytes(r)), wanted).amount, wanted.amount);
      passed += 1;
    } else assert.throws(() => checkTransaction(bytes, hex(scalarBytes(r)), wanted), { code: "check_failed" }, `run ${run}`);
  }
  assert.ok(passed > 0, "the right one came up");
});
