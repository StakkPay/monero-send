/** Makes test/transactions.json: real transactions of throwaway wallets, each taken by the official node. */
import { writeFileSync } from "node:fs";
import { Engine, type Prepared } from "../src/index.ts";
import type { SignedTransaction } from "../src/engine.ts";
import { openSession, send, XMR } from "./helpers.ts";
import { testKeys, TestNetwork } from "./network.ts";

async function main() {
  const network = await TestNetwork.start();
  const [alice, bob] = [testKeys("alice"), testKeys("bob")];
  const signed: SignedTransaction[] = [];
  // The transaction's own key never leaves a session. For these tests it is caught on the way.
  const sign = Engine.prototype.sign;
  Engine.prototype.sign = function (request) {
    signed.push(sign.call(this, request));
    return signed.at(-1)!;
  };
  try {
    await network.restore("bob", bob);
    const { address: sub } = await network.call<{ address: string }>("create_address", { account_index: 0 });
    const { integrated_address: integrated } = await network.call<{ integrated_address: string }>("make_integrated_address", { payment_id: "0123456789abcdef" });
    for (let i = 0; i < 3; i += 1) {
      await network.pay(Array.from({ length: 8 }, () => ({ address: alice.address, amount: Number(XMR) })));
      await network.mine(1);
    }
    await network.mine(10);
    const session = await openSession(network.chain(), alice);
    const wishes: [what: string, address: string, amount: bigint | null, other: string][] = [
      ["main", bob.address, XMR / 2n, sub], ["sub", sub, XMR / 3n, bob.address], ["integrated", integrated, XMR / 4n, bob.address],
      ["own", alice.address, XMR / 5n, bob.address], ["all", bob.address, null, sub], ["many", sub, 15n * XMR, integrated],
    ];
    const rows = [];
    for (const [what, address, amount, other] of wishes) {
      await session.sync();
      const all = session.state.coins;
      const inUse = what === "all" ? new Set(all.filter((coin) => coin.spentAt === null).slice(2).map((coin) => coin.keyImage)) : undefined;
      const prepared: Prepared = await session.prepare({ address, amount, inUse });
      await send(network, prepared);
      await network.mine(1);
      const coins = prepared.keyImages.map((image) => all.find((coin) => coin.keyImage === image)!).map(({ keyImage, globalIndex, amount: held }) => ({ keyImage, globalIndex, amount: held }));
      rows.push({ what, transaction: prepared.transaction, transactionKey: signed.at(-1)!.transactionKey, wanted: { network: "mainnet", address, amount: amount?.toString() ?? null, coins, ownAddress: alice.address, viewKey: alice.viewKey }, other });
    }
    writeFileSync(new URL("transactions.json", import.meta.url), `${JSON.stringify(rows, null, 1)}\n`);
  } finally {
    await network.stop();
  }
}
void main();
