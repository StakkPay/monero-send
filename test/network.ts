/**
 * A private Monero network for the tests: the official node, which mines when told to, and the official wallet, which
 * pays us and says whether our numbers are right. Everything runs on this computer, with money that doesn't exist.
 *
 *   MONEROD, MONERO_WALLET_RPC   the official programs, when they aren't on PATH
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chain, MoneroNode, TransactionProof } from "../src/index.ts";
import { hex, littleEndian, unhex } from "../src/bytes.ts";
import { readTransaction } from "../src/transaction.ts";
import { G, hashToScalar, keccak } from "../src/curve.ts";

const programs = { node: process.env.MONEROD || "monerod", wallet: process.env.MONERO_WALLET_RPC || "monero-wallet-rpc" };

const PAST_BLOCKS = 1200;
const BASE = join(tmpdir(), `monero-send-base-${PAST_BLOCKS}`);

export async function jsonRpc<T = Record<string, unknown>>(url: string, method: string, params: object = {}): Promise<T> {
  const response = await fetch(`${url}/json_rpc`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "0", method, params }) });
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (!body.result) throw new Error(`${method}: ${body.error?.message ?? response.status}`);
  return body.result;
}

async function until(what: string, ready: () => Promise<unknown>, seconds = 60) {
  for (let left = seconds * 5; left > 0; left -= 1) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`waited too long for ${what}`);
}

/** Ports nobody uses right now, so several networks can run side by side. */
async function freePorts(count: number) {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => resolve(server)); })),
  );
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

export interface TestKeys {
  spendKey: string;
  viewKey: string;
  address: string;
}

export class TestNetwork {
  private programs: ChildProcess[] = [];
  private folder = mkdtempSync(join(tmpdir(), "monero-send-"));
  private wallets = new Map<string, string>();
  /** Address of the node, and of the official wallet used last. */
  node = "";
  wallet = "";
  private miner = "";

  /**
   * A network that already has a past: decoys are usually days old, so on an empty chain there are none to choose. That
   * past is mined once and kept in the computer's temporary folder; every test gets a copy of its own.
   */
  static async start() {
    if (!existsSync(BASE)) {
      const first = new TestNetwork();
      await first.guard(async () => {
        await first.up();
        await first.official("miner");
        await first.call("create_wallet", { filename: "miner", language: "English" });
        await first.mine(PAST_BLOCKS, (await first.call<{ address: string }>("get_address")).address);
        await first.call("refresh");
        await first.call("close_wallet");
      });
      await first.stop(false);
      try {
        renameSync(first.folder, BASE);
      } catch (error) {
        // Another test file made one at the same time. Either is as good.
        if (!existsSync(BASE)) throw error;
        rmSync(first.folder, { recursive: true, force: true });
      }
    }
    const network = new TestNetwork();
    cpSync(BASE, network.folder, { recursive: true });
    await network.guard(async () => {
      await network.up();
      await network.open("miner");
      network.miner = (await network.call<{ address: string }>("get_address")).address;
    });
    return network;
  }

  private async guard(work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private run(program: string, args: string[]) {
    this.programs.push(spawn(program, args, { stdio: "ignore" }));
  }

  private async up() {
    const [p2p, rpc, zmq] = await freePorts(3);
    this.node = `http://127.0.0.1:${rpc}`;
    process.once("exit", () => this.programs.forEach((program) => program.kill("SIGKILL")));
    this.run(programs.node, ["--regtest", "--keep-fakechain", "--offline", "--fixed-difficulty", "1", "--no-igd", "--non-interactive", "--data-dir", join(this.folder, "chain"), "--p2p-bind-port", String(p2p), "--rpc-bind-port", String(rpc), "--zmq-rpc-bind-port", String(zmq), "--disable-rpc-ban", "--log-file", join(this.folder, "node.log"), "--log-level", "0"]);
    await until("monerod", () => jsonRpc(this.node, "get_info"));
  }

  /** The official wallet program for one wallet. Each gets its own, because opening a file takes it seconds. */
  private async official(name: string) {
    const known = this.wallets.get(name);
    if (known) this.wallet = known;
    if (known) return false;
    const [port] = await freePorts(1);
    this.wallet = `http://127.0.0.1:${port}`;
    this.run(programs.wallet, ["--daemon-address", this.node, "--trusted-daemon", "--allow-mismatched-daemon-version", "--rpc-bind-port", String(port), "--disable-rpc-login", "--wallet-dir", this.folder, "--log-file", join(this.folder, `${name}.log`), "--log-level", "0"]);
    this.wallets.set(name, this.wallet);
    await until("monero-wallet-rpc", () => jsonRpc(this.wallet, "get_version"));
    return true;
  }

  async stop(remove = true) {
    const ended = this.programs.map((program) => new Promise<void>((resolve) => (program.exitCode === null && program.signalCode === null ? program.once("exit", () => resolve()) : resolve())));
    this.programs.forEach((program) => program.kill());
    const kill = setTimeout(() => this.programs.forEach((program) => program.kill("SIGKILL")), 10_000);
    await Promise.all(ended);
    clearTimeout(kill);
    if (remove) rmSync(this.folder, { recursive: true, force: true });
  }

  call<T = Record<string, unknown>>(method: string, params: object = {}) {
    return jsonRpc<T>(this.wallet, method, params);
  }

  /** Mines blocks. Without an address the test's own bank gets the rewards. */
  async mine(blocks: number, address = this.miner) {
    await jsonRpc(this.node, "generateblocks", { amount_of_blocks: blocks, wallet_address: address, starting_nonce: 0 });
  }

  /** Switches to one of the official wallets, up to date. */
  async open(filename: string) {
    if (await this.official(filename)) await this.call("open_wallet", { filename });
    await this.call("refresh");
  }

  /** Pays from the bank. */
  async pay(destinations: { address: string; amount: number }[], more: object = {}) {
    await this.open("miner");
    return this.call<{ tx_hash: string }>("transfer", { destinations, ...more });
  }

  /** Lets the official wallet open the same keys: the referee. */
  async restore(filename: string, keys: TestKeys) {
    await this.official(filename);
    await this.call("generate_from_keys", { filename, address: keys.address, spendkey: keys.spendKey, viewkey: keys.viewKey, restore_height: 0, password: "" });
    await this.call("refresh");
  }

  async height() {
    return (await jsonRpc<{ count: number }>(this.node, "get_block_count")).count - 1;
  }

  /** One real node, asked under several names. `change` lets a test bend what one of them says. */
  chain(nodes = 2, change?: (node: number, route: string, body: Uint8Array, ask: () => Promise<Uint8Array>) => Promise<Uint8Array>): Chain & { asked: { node: number; route: string }[] } {
    const asked: { node: number; route: string }[] = [];
    const ask = Array.from({ length: nodes }, (_, node): MoneroNode => (route, body) => {
      asked.push({ node, route });
      const honest = async () => new Uint8Array(await (await fetch(`${this.node}/${route}`, { method: "POST", body })).arrayBuffer());
      return change ? change(node, route, body, honest) : honest();
    });
    return {
      asked,
      votes: Math.min(2, nodes),
      tip: async () => {
        const { block_header: header } = await jsonRpc<{ block_header: { height: number; hash: string; timestamp: number } }>(this.node, "get_last_block_header");
        return { height: header.height, hash: header.hash, time: header.timestamp, nodes: ask };
      },
      inChain: async (blocks) => Promise.all(blocks.map(async ({ height, hash }) => height <= (await this.height()) && (await this.header(height)).hash === hash)),
      hash: async (height) => (await jsonRpc<{ block_header: { hash: string } }>(this.node, "get_block_header_by_height", { height })).block_header.hash,
    };
  }

  private async header(height: number) {
    return (await jsonRpc<{ block_header: { hash: string } }>(this.node, "get_block_header_by_height", { height })).block_header;
  }

  /** A transaction with its proof, as somebody who knows of it would hand it over. */
  async proof(txid: string): Promise<TransactionProof> {
    const ask = async (ids: string[]) => {
      const response = await fetch(`${this.node}/get_transactions`, { method: "POST", body: JSON.stringify({ txs_hashes: ids, prune: true, decode_as_json: true }) });
      return ((await response.json()) as { txs: { pruned_as_hex: string; prunable_hash: string; block_height: number; as_json: string }[] }).txs;
    };
    const [tx] = await ask([txid]);
    const height = tx!.block_height;
    const { blob, json } = await jsonRpc<{ blob: string; json: string }>(this.node, "get_block", { height });
    const block = JSON.parse(json) as { miner_tx: { vout: unknown[] }; tx_hashes: string[] };
    const place = block.tx_hashes.indexOf(txid);
    const others = place ? await ask(block.tx_hashes.slice(0, place)) : [];
    const before = others.reduce((sum, row) => sum + (JSON.parse(row.as_json) as { vout: unknown[] }).vout.length, block.miner_tx.vout.length);
    return { txid, height, hash: (await this.header(height)).hash, block: blob, place, before, transaction: tx!.pruned_as_hex, leftOut: tx!.prunable_hash };
  }

  /** What the node says about a transaction; null when it doesn't know it. */
  async transaction(id: string) {
    const response = await fetch(`${this.node}/get_transactions`, { method: "POST", body: JSON.stringify({ txs_hashes: [id] }) });
    const { txs } = (await response.json()) as { txs?: { as_hex: string; pruned_as_hex: string; prunable_as_hex: string; in_pool: boolean; relayed?: boolean; block_height: number }[] };
    return txs?.[0] ?? null;
  }

  /**
   * The node takes a transaction first and passes it on a moment later. Only then does it go into a block, so this waits for
   * it: with a large transaction on a busy computer, a block mined at once would come without it.
   */
  async send(transaction: string) {
    const response = await fetch(`${this.node}/send_raw_transaction`, { method: "POST", body: JSON.stringify({ tx_as_hex: transaction, do_not_relay: false }) });
    const answer = (await response.json()) as { status: string; reason?: string; double_spend?: boolean; not_relayed?: boolean };
    if (answer.status !== "OK") return answer;
    const { id } = readTransaction(unhex(transaction));
    await until("the node to pass a transaction on", async () => {
      const found = await this.transaction(id);
      return found && (!found.in_pool || found.relayed);
    }, 10);
    return answer;
  }

  async dropPool() {
    await jsonRpc(this.node, "flush_txpool");
  }

  /** Takes blocks back, as when the chain switches to another branch. */
  async takeBack(blocks: number) {
    await fetch(`${this.node}/pop_blocks`, { method: "POST", body: JSON.stringify({ nblocks: blocks }) });
  }
}

/** The keys as a session takes them. It overwrites them, so everyone gets their own. */
export const keyBytes = ({ spendKey, viewKey }: Pick<TestKeys, "spendKey" | "viewKey">) => ({ spendKey: unhex(spendKey), viewKey: unhex(viewKey) });

/** Keys and main address as Monero derives them from 32 bytes. Only for tests. */
export function testKeys(seed: string): TestKeys {
  const spend = hashToScalar(new TextEncoder().encode(seed));
  const spendKey = hex(littleEndian(spend, 32));
  const view = hashToScalar(littleEndian(spend, 32));
  const viewKey = hex(littleEndian(view, 32));
  return { spendKey, viewKey, address: encodeAddress(18, G.multiply(spend).toBytes(), G.multiply(view).toBytes()) };
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Writes an address, to test the reader with. */
export function encodeAddress(prefix: number, ...parts: Uint8Array[]) {
  const body = Uint8Array.from([prefix, ...parts.flatMap((part) => [...part])]);
  const bytes = [...body, ...keccak(body).subarray(0, 4)];
  let out = "";
  for (let at = 0; at < bytes.length; at += 8) {
    const block = bytes.slice(at, at + 8);
    let value = block.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
    let letters = "";
    for (let i = 0; i < [0, 2, 3, 5, 6, 7, 9, 10, 11][block.length]!; i += 1) {
      letters = ALPHABET[Number(value % 58n)] + letters;
      value /= 58n;
    }
    out += letters;
  }
  return out;
}
