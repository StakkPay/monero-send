# For an auditor

Where to start, what we already know is open, and how to check everything yourself. [DESIGN.md](DESIGN.md) explains the
design, the threat model and the limits; this file doesn't repeat them. **No outside audit has been done.**

## Scope

About 2,400 lines of code without comments: `engine/src` (Rust, compiled to WebAssembly, about 790) and `src` (TypeScript, about
1,600). `src/engine-hash.ts` has the SHA-256 of the engine they belong to.

Relied on, not ours: `monero-wallet` 0.2.0 and the monero-oxide crates below it, `curve25519-dalek` 4.1.3, `hkdf` 0.12.4, `sha2`
0.10.9, `@noble/curves` and `@noble/hashes` 2.4.0. Cypher Stack audited monero-oxide at version `48db06f`; 0.2.0 is newer.

Out of scope: Monero's protocol, multisig (not compiled in), and what a program around this package does. That program has to
save a payment before sending it and must not make a second one for the same bill.

## Look at this first

1. **`src/check.ts`** (with `transaction.ts` and `curve.ts`). It is the last thing between a mistake or a lie anywhere else and lost
   money. Can a finished transaction pass that pays something else, loses change, or costs more than the limit?
2. **`engine/src/sign.rs`.** `randomness` mixes 64 random bytes, the spend key and the whole request with HKDF. Can two different
   signatures ever share random numbers? Can one that is wrong leave the engine?
3. **The changes in monero-oxide from `48db06f` to 0.2.0**, above all `Point::biased_hash`, which was written anew and makes the key
   images, and the choice of decoys. We read them and ran Monero's own vectors. Nobody independent has.
4. **`engine/src/scan.rs`, `read_proof`.** Can block or transaction bytes be read in a second way that gives the same ID with
   other contents?
5. **Decoys** (`choicesFor`, `askAhead`, `hide` in `src/session.ts`, `engine/src/decoys.rs`). A coin should keep its group. Can a node
   still find the real coin, by lying, or by comparing questions?
6. **`src/chain.ts` and `agreed` in `src/nodes.ts`**: which nodes are believed. `chain.ts` is the newest part and was in no
   review at all.

## Rules that have to hold, whoever lies

1. Keys never leave the package: not in questions to nodes, errors or the saved state.
2. A payment pays exactly the address and amount asked for, takes at most the fee limit, and returns the rest to the wallet.
3. Random numbers are never used twice for different signatures.
4. Nobody can make the package show or spend money that isn't there. Hiding money for a while is possible.

## What we take for granted

- The page, the browser and its random numbers are honest.
- Two nodes that agree tell the truth. Money is safe without that, but coins can stay hidden and privacy suffers.
- Curve arithmetic in WebAssembly takes the same time for all secrets. We didn't measure that.

## Known open points

1. **[Issue 192](https://github.com/monero-oxide/monero-oxide/issues/192)** in monero-oxide: the place of the real coin in its ring
   influences how long some steps take.
2. **`before` has no proof.** How many outputs of a block came ahead of a proven transaction is taken on trust. If it is wrong,
   fetching the ring fails (`test/hints.test.ts`, "a wrong place in the chain").
3. **The check doesn't verify ring signatures and range proofs.** The engine does, and so does the network.
4. **Keys in memory** are overwritten only as far as JavaScript allows.
5. **A second payment to the same one-time key** isn't noticed when only single transactions were read.
6. **A coin gets a second group of decoys** where the memory of the first is missing: another device, cleared data, a session
   without `decoys`.
7. **Decoys can be asked for before the keys are there** (`arrange`), so nodes may see a group although nothing is sent.
8. **A payment is signed while nodes are still asked whether its coins are unspent**, and thrown away if one isn't.
9. **Our payments can be told apart a little.** We pay the second fee step, where the official wallet often pays the first, and ask
   for 16 outputs per coin, where it asks for more.
10. **The choice of decoys** was compared once with the official wallet's formula, without a difference. No automatic test does that.

### Known advisories

From osv.dev on 2026-12-23, for every package in `Cargo.lock` and both `@noble` packages.

| Package | Advisory | Why it doesn't matter here |
| --- | --- | --- |
| `crypto-bigint` 0.5.5 | RUSTSEC-2026-0387: some steps don't take constant time | Used only for hash to point, on public keys. At most it adds to issue 192. Only monero-oxide can move to the fixed version |
| `curve25519-dalek` 4.1.3 | RUSTSEC-2026-0620: a mistake in the AVX-512 code | WebAssembly has no AVX-512, and we build the `serial` code. monero-oxide needs version 4 |

## Earlier reviews

One, by an AI, on 2026-12-23. It is no replacement for yours. It found no way to take or lose money here. What it did
find, all fixed and tested:

| | Finding |
| --- | --- |
| medium | A changed amount or address gave a coin new decoys, which told nodes the coin |
| medium | One lying node could change decoys by calling them locked, and find the real coin |
| low | A coin with an absurd lock time stopped the state from being saved |
| low | Signatures relied on the browser's random numbers alone |
| low | Known advisories weren't named |
| low | Keys lived longer than needed |

Fifty payments in a row on stagenet, Monero's public test network, then showed one more mistake, also fixed: a small leftover coin
could hide money that nobody had read yet, and a payment was refused with `not_enough`.

## Check it yourself

```sh
pnpm install
pnpm engine:check     # builds engine.wasm and compares it with the one here
pnpm test:engine && pnpm types
MONEROD=/path/to/monerod MONERO_WALLET_RPC=/path/to/monero-wallet-rpc pnpm test
```

No test touches a public network or uses real money. The keys in the tests are made from words like "alice", and
`test/transactions.json` holds payments of such wallets on a private network.
