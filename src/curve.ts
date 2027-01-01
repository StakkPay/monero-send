/**
 * What Monero does with points and hashes, spelled with @noble/curves. Used only to check what the engine built. The
 * engine uses other libraries for the same mathematics, so a mistake in either shows up as a difference.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { fromLittleEndian, littleEndian, varint } from "./bytes.ts";

export type Point = InstanceType<typeof ed25519.Point>;
export const G = ed25519.Point.BASE;
/** The generator for amounts: rct::H in src/ringct/rctTypes.h. */
export const H = ed25519.Point.fromHex("8b655970153799af2aeadc9ff1add0ea6c7251d54154cfa92c173a0dd39c1f94");
const ORDER = ed25519.Point.Fn.ORDER;

const ascii = (text: string) => new TextEncoder().encode(text);

export function keccak(...parts: Uint8Array[]) {
  const hash = keccak_256.create();
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export const hashToScalar = (...parts: Uint8Array[]) => fromLittleEndian(keccak(...parts)) % ORDER;
export const scalarBytes = (scalar: bigint) => littleEndian(scalar, 32);

/** A private key from its bytes. Throws for zero and for what isn't fully reduced. */
export function readScalar(bytes: Uint8Array) {
  const scalar = fromLittleEndian(bytes);
  if (bytes.length !== 32 || scalar === 0n || scalar >= ORDER) throw new RangeError("not a private key");
  return scalar;
}

/** A public key from its bytes. Throws for what no private key belongs to, among it the identity and points with torsion. */
export function readPoint(bytes: Uint8Array) {
  const point = ed25519.Point.fromBytes(bytes);
  if (point.is0() || !point.isTorsionFree()) throw new RangeError("not a public key");
  return point;
}

/** The secret a sender and a recipient share: 8·r·V for one, 8·v·R for the other. */
export const sharedPoint = (secret: bigint, point: Point) => point.multiply(secret).multiply(8n).toBytes();

/** What one output is hidden with, worked out from the shared secret and the output's place in the transaction. */
export function outputSecrets(shared: Uint8Array, place: number) {
  const scalar = hashToScalar(shared, varint(place));
  const seed = scalarBytes(scalar);
  return {
    scalar,
    viewTag: keccak(ascii("view_tag"), shared, varint(place))[0]!,
    amountPad: keccak(ascii("amount"), seed).subarray(0, 8),
    mask: hashToScalar(ascii("commitment_mask"), seed),
  };
}

/** What an integrated address's payment ID is hidden with. */
export const paymentIdPad = (shared: Uint8Array) => keccak(shared, Uint8Array.of(0x8d)).subarray(0, 8);

export const commit = (mask: bigint, amount: bigint) => (amount === 0n ? G.multiply(mask) : G.multiply(mask).add(H.multiply(amount)));
