/** The simplest `Chain`: Monero nodes by their addresses. Programs that need another way there write their own. */
import { isHex, join } from "./bytes.ts";
import { MoneroError } from "./errors.ts";
import { agreed, opinions, type Chain, type MoneroNode, type MoneroTip } from "./nodes.ts";

export interface ConnectOptions {
  /** How many nodes have to say the same. 2 unless given; 1 only makes sense when the node is your own. */
  votes?: number;
  /** Used in place of the global `fetch`, for a proxy for example. */
  fetch?: typeof fetch;
}

/** The largest answers, 100 full blocks, are a few MB. A node must not be able to fill the memory. */
const MOST_BYTES = 40_000_000;
const WAIT_MS = 90_000;
/** Two miners can find a block at once. The nodes agree again at most this many blocks below. */
const TIP_TRIES = 3;
/** Questions under way at a time, for each node. Public nodes refuse a fourth connection from the same address. */
const AT_ONCE = 2;
/** A node that refuses a connection is asked again after these waits. Even polite use meets a refusal now and then. */
const AGAIN_MS = [500, 1500];

type Header = { height: number; hash: string; time: number };
const sameHeader = (a: Header, b: Header) => a.height === b.height && a.hash === b.hash && a.time === b.time;

async function readUpTo(body: ReadableStream<Uint8Array>, most: number) {
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = body.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    length += next.value.length;
    if (length > most) {
      await reader.cancel();
      throw new MoneroError("bad_node", "A Monero node sent too much.");
    }
    parts.push(next.value);
  }
  return join(...parts);
}

/** Lets `most` pieces of work run at a time. The others wait for their turn. */
function turns(most: number) {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running === most) await new Promise<void>((go) => waiting.push(go));
    else running += 1;
    try {
      return await work();
    } finally {
      // Whoever is next takes over this place, so nobody can slip in between.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

function nodeAt(url: string, ask: typeof fetch): MoneroNode {
  const inTurn = turns(AT_ONCE);
  const once: MoneroNode = async (route, body) => {
    const response = await ask(`${url}/${route}`, { method: "POST", body, signal: AbortSignal.timeout(WAIT_MS) });
    if (!response.ok || !response.body) throw new MoneroError("bad_node", "A Monero node doesn't answer.");
    return readUpTo(response.body, MOST_BYTES);
  };
  return (route, body) =>
    inTurn(async () => {
      for (const wait of AGAIN_MS) {
        try {
          return await once(route, body);
        } catch (error) {
          // `fetch` reports a refused connection this way. An answer, however bad, isn't asked for again.
          if (!(error instanceof TypeError)) throw error;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
      return once(route, body);
    });
}

async function askHeader(node: MoneroNode, height?: number): Promise<Header> {
  const question = height === undefined ? { method: "get_last_block_header" } : { method: "get_block_header_by_height", params: { height } };
  const answer = await node("json_rpc", new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "0", ...question })));
  try {
    const { result } = JSON.parse(new TextDecoder().decode(answer)) as { result: { block_header: { height: number; hash: string; timestamp: number } } };
    const { height: at, hash, timestamp: time } = result.block_header;
    if (!Number.isSafeInteger(at) || at < 0 || (height ?? at) !== at || !isHex(hash, 32) || !Number.isSafeInteger(time)) throw new RangeError();
    return { height: at, hash, time };
  } catch {
    throw new MoneroError("bad_node", "A Monero node sent an unreadable block header.");
  }
}

/** The highest block that `votes` nodes have, so neither one that lags nor one that claims a longer chain moves it. */
async function newest(nodes: MoneroNode[], votes: number): Promise<MoneroTip & { nodes: MoneroNode[] }> {
  const told = await opinions(nodes, votes, async (node) => ({ node, header: await askHeader(node) }));
  const top = told.map(({ header }) => header.height).sort((a, b) => b - a)[votes - 1]!;
  for (let height = top; height > Math.max(0, top - TIP_TRIES); height -= 1) {
    const there = told.filter(({ header }) => header.height >= height);
    const headers = await Promise.allSettled(there.map(async ({ node, header }) => (header.height === height ? header : askHeader(node, height))));
    const camps: { header: Header; nodes: MoneroNode[] }[] = [];
    for (const [i, answer] of headers.entries()) {
      if (answer.status === "rejected") continue;
      const camp = camps.find(({ header }) => sameHeader(header, answer.value));
      if (camp) camp.nodes.push(there[i]!.node);
      else camps.push({ header: answer.value, nodes: [there[i]!.node] });
    }
    const [most, second] = camps.sort((a, b) => b.nodes.length - a.nodes.length);
    if (most && most.nodes.length >= votes && most.nodes.length > (second?.nodes.length ?? 0)) return { ...most.header, nodes: most.nodes };
  }
  throw new MoneroError("nodes_disagree", "The Monero nodes don't agree on the newest block.");
}

/**
 * Asks these Monero nodes. Give the addresses of nodes run by different people: `votes` counts nodes, and can't know that
 * two of them belong to the same person. In a browser, the nodes have to allow questions from web pages (CORS).
 */
export function connect(urls: string[], { votes = 2, fetch: ask = (...question) => fetch(...question) }: ConnectOptions = {}): Chain {
  const addresses = [...new Set(urls.map((url) => new URL(url).href.replace(/\/+$/, "")))];
  if (!Number.isSafeInteger(votes) || votes < 1 || votes > addresses.length) throw new RangeError(`${votes} nodes have to agree, and ${addresses.length} are given.`);
  const nodes = addresses.map((url) => nodeAt(url, ask));
  const hash = async (height: number) => (await agreed(nodes, votes, (node) => askHeader(node, height), sameHeader))[0]!.hash;
  return {
    votes,
    tip: () => newest(nodes, votes),
    hash,
    inChain: async (blocks) => {
      const real: boolean[] = [];
      for (let at = 0; at < blocks.length; at += AT_ONCE) {
        real.push(...(await Promise.all(blocks.slice(at, at + AT_ONCE).map(async (block) => (await hash(block.height)) === block.hash))));
      }
      return real;
    },
  };
}
