import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export const hex = bytesToHex;
export const unhex = hexToBytes;

export const isHex = (text: unknown, bytes: number): text is string => typeof text === "string" && text.length === bytes * 2 && /^[0-9a-f]*$/.test(text);

export function join(...parts: ArrayLike<number>[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export const xor = (a: Uint8Array, b: Uint8Array) => a.map((byte, i) => byte ^ b[i]!);

/** A whole number as a fixed count of bytes, lowest first, as Monero writes everything. */
export function littleEndian(value: bigint | number, length: number) {
  const out = new Uint8Array(length);
  let rest = BigInt(value);
  for (let i = 0; i < length; i += 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new RangeError("the number doesn't fit");
  return out;
}

export function fromLittleEndian(bytes: Uint8Array) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

export function varint(value: bigint | number) {
  const out: number[] = [];
  let rest = BigInt(value);
  for (; rest >= 0x80n; rest >>= 7n) out.push(Number(rest & 0x7fn) | 0x80);
  out.push(Number(rest));
  return Uint8Array.from(out);
}

/** Reads bytes in order, and throws instead of ever reading past the end. */
export class Reader {
  at = 0;
  constructor(readonly bytes: Uint8Array) {}

  get left() {
    return this.bytes.length - this.at;
  }

  take(length: number) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.left) throw new RangeError("the data ends too early");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  byte() {
    return this.take(1)[0]!;
  }

  hex(length: number) {
    return hex(this.take(length));
  }

  number(length: number) {
    return fromLittleEndian(this.take(length));
  }

  /** A varint of at most 64 bits, in its only allowed form: a number written longer than needed is refused. */
  varint() {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = this.byte();
      if (byte === 0 && shift > 0n) break;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        if (value >> 64n) break;
        return value;
      }
    }
    throw new RangeError("unreadable number");
  }

  /** A varint used as a count or a height. */
  count() {
    const value = this.varint();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("the number is too large");
    return Number(value);
  }

  end() {
    if (this.left) throw new RangeError("there are extra bytes");
  }
}
