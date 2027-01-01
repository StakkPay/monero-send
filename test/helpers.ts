import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Engine, MoneroSession, newState, type Chain, type Prepared, type SessionOptions } from "../src/index.ts";
import { coinsOf } from "../src/state.ts";
import { keyBytes, type TestKeys, type TestNetwork } from "./network.ts";

export const XMR = 1_000_000_000_000n;
export const engineFile = () => new Uint8Array(readFileSync(new URL("../engine.wasm", import.meta.url)));

/** A private network is young, so its miners earn, and its fees are, a hundred times what they are on the real one. */
export const HIGH_FEES = { perByte: 10n ** 9n, total: 10n ** 13n };

export async function openSession(chain: Chain, keys: TestKeys, more: Partial<SessionOptions> & { lastAddress?: number } = {}) {
  return MoneroSession.open({ engine: await Engine.start(engineFile()), chain, network: "mainnet", keys: keyBytes(keys), address: keys.address, lastAddress: 0, state: newState(1), feeLimit: HIGH_FEES, ...more });
}

export const refuses = (work: Promise<unknown>, code: string) => assert.rejects(work, (error: { code?: string }) => (assert.equal(error.code, code), true));

/** Sends a prepared transaction to the node, which has to take it. */
export async function send(network: TestNetwork, prepared: Prepared) {
  const answer = await network.send(prepared.transaction);
  assert.equal(answer.status, "OK", JSON.stringify(answer));
}

interface OfficialCoin {
  amount: number;
  key_image: string;
  spent: boolean;
  unlocked: boolean;
  subaddr_index: { major: number; minor: number };
}

/**
 * The official wallet, with the same keys, has to see the same money: the balance, what of it can be spent now, and every
 * single coin with its amount, key image and address.
 */
export async function referee(network: TestNetwork, name: string, session: MoneroSession) {
  await session.sync();
  await network.open(name);
  const official = await network.call<{ balance: number; unlocked_balance: number }>("get_balance", { account_index: 0 });
  const { transfers = [] } = await network.call<{ transfers?: OfficialCoin[] }>("incoming_transfers", { transfer_type: "available", account_index: 0 });
  const ours = session.balance();
  assert.equal(ours.total, BigInt(official.balance), "balance");
  assert.equal(ours.spendable, BigInt(official.unlocked_balance), "spendable");
  const line = (image: string, amount: string | number, address: number) => `${image} ${amount} ${address}`;
  assert.deepEqual(
    coinsOf(session.state).map((coin) => line(coin.keyImage, coin.amount, coin.address)).sort(),
    transfers.map((coin) => line(coin.key_image, coin.amount, coin.subaddr_index.minor)).sort(),
    "coins",
  );
  return ours;
}
