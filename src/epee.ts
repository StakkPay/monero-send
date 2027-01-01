/**
 * The binary format nodes speak on their `.bin` routes ("portable storage"): contrib/epee/include/storages in the Monero
 * source. The JSON routes would do too, but are several times larger, and blocks are what takes the time.
 */
import { join, littleEndian, Reader } from "./bytes.ts";

const HEADER = [0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01];
const TYPE = { int64: 1, int32: 2, int16: 3, int8: 4, uint64: 5, uint32: 6, uint16: 7, uint8: 8, double: 9, string: 10, bool: 11, object: 12, array: 13 } as const;
const ARRAY = 0x80;
const SIZE: Partial<Record<number, number>> = { 1: 8, 2: 4, 3: 2, 4: 1, 5: 8, 6: 4, 7: 2, 8: 1 };
/** Nodes nest four levels at most. More is an attempt to exhaust the stack. */
const DEEPEST = 10;

export type EpeeValue = bigint | boolean | Uint8Array | EpeeObject | EpeeValue[];
export interface EpeeObject {
  [name: string]: EpeeValue;
}

function size(value: number) {
  if (value < 1 << 6) return littleEndian(value * 4, 1);
  if (value < 1 << 14) return littleEndian(value * 4 + 1, 2);
  if (value < 2 ** 30) return littleEndian(value * 4 + 2, 4);
  throw new RangeError("too long");
}

function write(value: EpeeValue): [type: number, bytes: Uint8Array] {
  if (typeof value === "bigint") return [TYPE.uint64, littleEndian(value, 8)];
  if (typeof value === "boolean") return [TYPE.bool, Uint8Array.of(value ? 1 : 0)];
  if (value instanceof Uint8Array) return [TYPE.string, join(size(value.length), value)];
  if (Array.isArray(value)) {
    const items = value.map(write);
    if (!items.length || items.some(([type]) => type !== items[0]![0])) throw new TypeError("a list needs items of one type");
    return [items[0]![0] | ARRAY, join(size(items.length), ...items.map(([, bytes]) => bytes))];
  }
  return [TYPE.object, writeObject(value)];
}

function writeObject(object: EpeeObject) {
  const entries = Object.entries(object).map(([name, value]) => {
    const [type, bytes] = write(value);
    return join([name.length], new TextEncoder().encode(name), [type], bytes);
  });
  return join(size(entries.length), ...entries);
}

export function writeEpee(object: EpeeObject) {
  return join(HEADER, writeObject(object));
}

function readSize(from: Reader) {
  const first = from.byte();
  const rest = from.take((1 << (first & 3)) - 1);
  let value = BigInt(first);
  rest.forEach((byte, i) => (value |= BigInt(byte) << BigInt(8 * (i + 1))));
  value >>= 2n;
  // Every item takes at least a byte, so a larger count is a lie; stop before making room for it.
  if (value > BigInt(from.left)) throw new RangeError("the data ends too early");
  return Number(value);
}

function read(from: Reader, type: number, depth: number): EpeeValue {
  if (depth > DEEPEST) throw new RangeError("nested too deeply");
  if (type & ARRAY) return Array.from({ length: readSize(from) }, () => read(from, type & ~ARRAY, depth + 1));
  if (type === TYPE.object) return readObject(from, depth + 1);
  if (type === TYPE.string) return from.take(readSize(from));
  if (type === TYPE.bool) return from.byte() !== 0;
  const bytes = SIZE[type];
  if (!bytes) throw new RangeError("unknown type");
  // Signed numbers are only used where nodes never send a negative one.
  return from.number(bytes);
}

function readObject(from: Reader, depth: number): EpeeObject {
  const out: EpeeObject = Object.create(null) as EpeeObject;
  for (let left = readSize(from); left > 0; left -= 1) {
    const name = String.fromCharCode(...from.take(from.byte()));
    if (name in out) throw new RangeError("the same name twice");
    out[name] = read(from, from.byte(), depth);
  }
  return out;
}

export function readEpee(bytes: Uint8Array): EpeeObject {
  const from = new Reader(bytes);
  if (HEADER.some((byte) => from.byte() !== byte)) throw new RangeError("not in the binary format");
  const out = readObject(from, 0);
  from.end();
  return out;
}
