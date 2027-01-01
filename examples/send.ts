/**
 * A whole payment, from keys to the network. Try it on stagenet, Monero's test network, whose coins are worth nothing:
 *
 *   SPEND_KEY=… VIEW_KEY=… ADDRESS=5… FROM_BLOCK=… TO=… AMOUNT=0.01 NODES=http://one…,http://two… npx tsx examples/send.ts
 *
 * FROM_BLOCK: a block just before the wallet's first payment. Everything after it is read, which can take a while.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { connect, Engine, MoneroSession, newState, type FeeLimit, type Network, type Prepared } from "../src/index.ts";

export interface Example {
  network: Network;
  nodes: string[];
  spendKey: string;
  viewKey: string;
  address: string;
  fromBlock: number;
  to: string;
  /** In piconero: 1 XMR is 1_000_000_000_000. */
  amount: bigint;
  /** Only for private test networks. */
  feeLimit?: FeeLimit;
  /** Has to finish before the payment is sent. */
  save(payment: Prepared): void | Promise<void>;
}

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));

async function submit(node: string, transaction: string) {
  const response = await fetch(`${node}/send_raw_transaction`, { method: "POST", body: JSON.stringify({ tx_as_hex: transaction }) });
  const { status } = (await response.json()) as { status: string };
  if (status !== "OK") throw new Error("The node refused the payment. Another one may have it: ask for its ID before doing anything else.");
}

export async function sendMonero({ network, nodes, spendKey, viewKey, address, fromBlock, to, amount, feeLimit, save }: Example) {
  const engine = await Engine.start(new Uint8Array(readFileSync(new URL("../engine.wasm", import.meta.url))));
  const session = MoneroSession.open({
    engine, network, address, chain: connect(nodes), keys: { spendKey: bytes(spendKey), viewKey: bytes(viewKey) }, lastAddress: 0, state: newState(fromBlock), feeLimit,
  });
  try {
    await session.sync();
    const payment = await session.prepare({ address: to, amount });
    // First save, then send. After a crash or a lost answer, send these same bytes again, and never make a new payment.
    await save(payment);
    await submit(nodes[0]!, payment.transaction);
    return payment;
  } finally {
    session.close();
  }
}

/** Exact, unlike a calculation with JavaScript's numbers. */
function piconero(xmr: string) {
  const [, whole, part = ""] = /^(\d+)(?:\.(\d{1,12}))?$/.exec(xmr) ?? [];
  if (whole === undefined) throw new Error("AMOUNT is a number of XMR such as 0.01.");
  return BigInt(whole + part.padEnd(12, "0"));
}

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

async function main() {
  const payment = await sendMonero({
    network: "stagenet", nodes: setting("NODES").split(","), spendKey: setting("SPEND_KEY"), viewKey: setting("VIEW_KEY"), address: setting("ADDRESS"),
    fromBlock: Number(setting("FROM_BLOCK")), to: setting("TO"), amount: piconero(setting("AMOUNT")),
    // "wx" fails when the file is there already: then an earlier payment has to be looked into first.
    save: ({ transaction }) => writeFileSync("payment.txt", transaction, { flag: "wx" }),
  });
  console.log(`Sent. Transaction ${payment.id}, fee ${payment.fee} piconero.`);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main();
