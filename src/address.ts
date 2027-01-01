/** Reads a Monero address: src/common/base58.cpp and src/cryptonote_basic/cryptonote_basic_impl.cpp in the Monero source. */
import { hex, join, sameBytes, Reader } from "./bytes.ts";
import { keccak, readPoint, type Point } from "./curve.ts";
import { MoneroError } from "./errors.ts";

export type Network = "mainnet" | "stagenet" | "testnet";
export type AddressKind = "standard" | "integrated" | "subaddress";
export interface Address {
  kind: AddressKind;
  spend: Point;
  view: Point;
  /** Only in an integrated address: tells the recipient who paid. */
  paymentId: Uint8Array | null;
}

/** First number of an address: src/cryptonote_config.h, CRYPTONOTE_PUBLIC_*_BASE58_PREFIX. */
const PREFIXES: Record<Network, Record<AddressKind, number>> = {
  mainnet: { standard: 18, integrated: 19, subaddress: 42 },
  testnet: { standard: 53, integrated: 54, subaddress: 63 },
  stagenet: { standard: 24, integrated: 25, subaddress: 36 },
};

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Letters that 0, 1, 2 … 8 bytes take. Monero writes 8 bytes at a time. */
const LETTERS = [0, 2, 3, 5, 6, 7, 9, 10, 11];

function decodeBase58(text: string) {
  const parts: Uint8Array[] = [];
  for (let at = 0; at < text.length; at += 11) {
    const letters = text.slice(at, at + 11);
    const length = LETTERS.indexOf(letters.length);
    if (length < 1) throw new RangeError("wrong length");
    let value = 0n;
    for (const letter of letters) {
      const digit = ALPHABET.indexOf(letter);
      if (digit < 0) throw new RangeError("wrong letter");
      value = value * 58n + BigInt(digit);
    }
    const bytes = new Uint8Array(length);
    for (let i = length - 1; i >= 0; i -= 1) {
      bytes[i] = Number(value & 0xffn);
      value >>= 8n;
    }
    if (value) throw new RangeError("too large");
    parts.push(bytes);
  }
  return join(...parts);
}

function decode(text: string) {
  const bytes = decodeBase58(text);
  const body = bytes.subarray(0, -4);
  if (bytes.length < 5 || !sameBytes(keccak(body).subarray(0, 4), bytes.subarray(-4))) throw new RangeError("wrong checksum");
  return new Reader(body);
}

function kindOf(prefix: number, network: Network) {
  return (Object.keys(PREFIXES[network]) as AddressKind[]).find((kind) => PREFIXES[network][kind] === prefix);
}

/** Throws `bad_address`, or `wrong_network` for a sound address of another network. */
export function readAddress(text: string, network: Network): Address {
  let kind: AddressKind | undefined;
  try {
    const from = decode(text);
    const prefix = from.count();
    kind = kindOf(prefix, network);
    if (kind) {
      const address = { kind, spend: readPoint(from.take(32)), view: readPoint(from.take(32)), paymentId: kind === "integrated" ? from.take(8) : null };
      from.end();
      return address;
    }
    const other = (Object.keys(PREFIXES) as Network[]).find((name) => kindOf(prefix, name));
    if (other) throw new MoneroError("wrong_network", `This is a ${other} address.`);
  } catch (error) {
    if (error instanceof MoneroError) throw error;
  }
  throw new MoneroError("bad_address", "This is not a Monero address.");
}

/** Whether two addresses are paid the same way, however they are written. */
export const samePayee = (a: Address, b: Address) => a.spend.equals(b.spend) && a.view.equals(b.view) && hex(a.paymentId ?? new Uint8Array()) === hex(b.paymentId ?? new Uint8Array());
