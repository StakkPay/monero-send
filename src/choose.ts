/** Which coins to spend. */
import { MoneroError } from "./errors.ts";
import type { FeeRate } from "./nodes.ts";
import type { Coin } from "./state.ts";

/**
 * The most coins in one transaction. The network's limit is about 210. This stays below it because every coin takes a
 * phone some work and 16 outputs to fetch.
 */
export const MOST_COINS = 120;

/** Bytes of a transaction with two outputs, and of each coin in it, rounded up. The engine works out the exact fee. */
const BASE_BYTES = 900n;
const COIN_BYTES = 710n;

const largestFirst = (a: Coin, b: Coin) => (BigInt(a.amount) < BigInt(b.amount) ? 1 : BigInt(a.amount) > BigInt(b.amount) ? -1 : 0);
export const sumOf = (coins: Coin[]) => coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);

const feeOf = (coins: number, rate: FeeRate) => rate.perByte * (BASE_BYTES + COIN_BYTES * BigInt(coins)) + rate.rounding;

/** Whether these coins surely pay the amount and the fee. If not, they may still be just enough: the sizes are rounded up. */
export const surelyCovers = (coins: Coin[], amount: bigint, rate: FeeRate) => sumOf(coins) >= amount + feeOf(coins.length, rate);

/** The least that is left of these coins after paying to move them. */
function mostOf(coins: Coin[], rate: FeeRate) {
  const chosen = coins.slice(0, MOST_COINS);
  const most = sumOf(chosen) - feeOf(chosen.length, rate);
  return most > 0n ? most : 0n;
}

export interface Choice {
  /** Piconero to send, or null for everything. */
  amount: bigint | null;
  rate: FeeRate;
  /**
   * Key images of an earlier transaction that may still turn up. Spending one of its coins again makes sure that only
   * one of the two can ever count.
   */
  mustReplace?: ReadonlySet<string>;
}

/**
 * One coin that covers it all if there is one, the smallest such; else the largest ones first, which takes the fewest.
 * Coins that cost more to spend than they hold stay where they are.
 */
export function chooseCoins(spendable: Coin[], { amount, rate, mustReplace }: Choice): Coin[] {
  const coins = spendable.filter((coin) => BigInt(coin.amount) > rate.perByte * COIN_BYTES).sort(largestFirst);
  const notEnough = () => new MoneroError("not_enough", "The coins that can be spent now don't cover the amount and the fee.", mostOf(coins, rate));

  const chosen: Coin[] = [];
  if (mustReplace?.size) {
    const shared = coins.find((coin) => mustReplace.has(coin.keyImage));
    // Nothing can be sent now, however small. Naming an amount would only send the merchant in circles.
    if (!shared) throw new MoneroError("not_enough", "The coin that has to be spent again can't be spent now.", 0n);
    chosen.push(shared);
  }
  const rest = coins.filter((coin) => !chosen.includes(coin));
  if (amount === null) {
    chosen.push(...rest.slice(0, MOST_COINS - chosen.length));
    if (!chosen.length) throw notEnough();
    return chosen;
  }

  const covers = (picked: Coin[]) => surelyCovers(picked, amount, rate);
  if (chosen.length && covers(chosen)) return chosen;
  const single = rest.findLast((coin) => covers([...chosen, coin]));
  if (single) return [...chosen, single];
  while (rest.length && chosen.length < MOST_COINS) {
    chosen.push(rest.shift()!);
    if (covers(chosen)) return chosen;
  }
  if (rest.length) throw new MoneroError("too_many_coins", "This takes more coins than fit in one transaction.", mostOf(coins, rate));
  // The sizes above are rounded up. All coins together may still be just enough; the engine knows exactly.
  if (chosen.length && sumOf(chosen) > amount) return chosen;
  throw notEnough();
}
