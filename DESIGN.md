# How monero-send works, and what it relies on

The [README](README.md) says what the package does and how to use it. This is for people who want to judge it or build on
it. [AUDIT.md](AUDIT.md) says where an auditor should start.

## Your own way to the network

`connect(addresses)` asks nodes directly and is enough for most. It asks each node at most two questions at a time, because public
nodes refuse more. Many public nodes don't answer web pages, so a site often
has to pass the questions on through its server. For that, write your own `Chain`; `monero-send/nodes` has the parts for it.

`chain` is how you reach nodes ([`Chain` in src/nodes.ts](src/nodes.ts)): the newest block several nodes agree on, a
block's hash by height, which of some blocks are in the chain, and how many nodes have to say the same (`votes`, at least
2 unless the only node is yours). With `past` it can also hand over a kept copy of how many outputs each block added.
Everything it refuses is a `MoneroError` with a `code` ([src/errors.ts](src/errors.ts)).

Give the session a `decoys` memory ([`DecoyMemory` in src/session.ts](src/session.ts)) too. See [Decoys](#decoys-stay-the-same).

After a payment that failed or got no answer, don't just make another one. Give `prepare` the key images of earlier
payments that may still count: `inUse` leaves their coins alone, and `mustReplace` spends one of them again, so that only
one of the two payments can ever be in a block.

## What happens before the keys are there

Signing takes most of the time that is left, so all else is done earlier. None of it is needed: `prepare` does what is missing.

- **`look`** takes *claims*: a transaction, its height, and what it is said to have paid. A claim is only good for
  choosing coins. The ones a payment uses are proven before it is signed; if one was wrong, the coins are chosen again.
- **`arrange`** chooses coins, asks whether they are unspent, and fetches the fee and decoys. It is good for one payment: this
  address, this amount, these rules, this newest block, once, for a minute. Whatever differs is made anew. Random numbers
  for the signature are drawn when signing. Only the decoys stay the same, see below.
- **A coin nobody read yet** needs the keys to be recognised. When the claim names the coin's one-time key (which is public),
  the engine gets its place in the chain from the proof, and its decoys can be fetched. They come from a seed and
  the place, so the real coin gets the same ones after `unlock`, and nodes are asked once. If the coin isn't what was
  claimed, those decoys are of no use to anything else.
- **While signing**, nodes are asked again when an answer is missing. The payment isn't handed over before the coins are
  seen unspent. If one was spent, it is dropped and made with other coins and other random numbers.

## Decoys stay the same

A coin has one group of decoys, whatever it is meant to pay. If it had a second one, nodes that saw both would know which
output the two have in common: the coin. A session therefore keeps, for each coin, a random seed and the newest block
at the first question. The engine chooses from the output counts up to that block only, so new blocks change nothing. The official
wallet keeps its groups too.

`decoys.keep` makes this last longer than a session. It is asked before any node is, and whoever kept a seed first wins, also
between two tabs. What remains:

- **Another device or browser, cleared site data, a private window, or storage that fails** has no memory, so the coin gets a
  second group there. A payment isn't held up for that.
- **A part of the group can change** after a deep reorganisation, or when a decoy was a mining reward that was still locked (60 blocks) at the
  first look and isn't any more. The first question is the same all the same, so in the second case nodes don't learn the coin.
- **Whoever can read the memory** can compute which output of a group is real. Keep it on the device.
- **Whoever gives you `chain`** sees all of this anyway.

## Two ways to find the coins

`sync` reads every block since the state's first one. It misses nothing, and takes minutes to hours.

`syncAt` takes transactions that somebody already knows pay or spend this wallet, each with a proof: the transaction
without its signatures, the block that holds it, and how many outputs came before it. It takes seconds, however old the wallet is.
The engine computes the transaction's ID from its bytes and requires that very ID at that place in the block; several
nodes have to say that the block is in the chain; and what the transaction holds is found with the wallet's own keys, just
as in `sync`. So a list of transactions can only leave something out. When at most 360 blocks (half a day) are missing,
`syncAt` reads them all instead.

After `syncAt`, `session.unread` says how many blocks nobody looked at. Offer `sync` to people who miss a coin. It
goes on where it stopped, and what it reads replaces what was found the quick way.

A coin found the quick way may have been spent by another device in a block we didn't read. Before every payment the nodes
are asked about the coins it would use. If one was spent, all are asked about, and others are chosen.

## What does the work

| Part | Who wrote it |
| --- | --- |
| Curve arithmetic, hashing, CLSAG signatures, Bulletproofs+, decoy selection, transaction layout, finding outputs | [`monero-wallet` 0.2.0](https://github.com/monero-oxide/monero-oxide) and its crates, unchanged |
| `engine/`: about 790 lines of Rust around it that pass data in and out | us |
| `src/check.ts` and what it uses: reads the finished transaction and proves what it does | us, on [`@noble/curves`](https://github.com/paulmillr/noble-curves) and `@noble/hashes` |
| `src/`: which nodes to believe, which coins to spend, what was found so far | us |

There is no cryptography of our own here. The engine is one WebAssembly file without imports: it can't reach the network,
the page, a clock or random numbers. The page hands it 64 fresh random bytes for every payment.

**The random numbers of a signature** come from HKDF (RFC 5869, the crates `hkdf` and `sha2`) with SHA-512. The salt is those 64
bytes, the secret is the spend key, and the context is a fixed label and the whole signing request. Good random bytes
alone are enough. If a browser ever repeated them, or somebody knew them, the result would still be secret and
different for every other request; for exactly the same request it is exactly the same transaction. Mixing the key and the message in is an
established way to make signatures safe against bad random numbers (RFC 6979, section 3.6, and BIP 340 do the same with
other functions).

`engine/build.sh` builds the file. The compiler and every package are pinned, and `engine/rustc.sh` takes out what depends on
the computer, so anyone gets the same bytes: macOS (ARM) and Linux (ARM and Intel) did. `engine/build.sh --check` proves it. The loader compares the SHA-256 before running the file.

### Why this library

monero-oxide was written for Serai and audited by Cypher Stack (version `48db06f`). It can be compiled to do only what a
send needs, and split so that keys, network and saving stay apart. The alternative is the official wallet's whole code
compiled for browsers (monero-ts): much larger, and it talks to nodes and decides by itself.

### Audited version or 0.2.0?

0.2.0, not the audited one. The audited version has a mistake that costs privacy: **its first question to the node never
contained the real coin**, so a node could tell which output was being spent. We read every change between the two in the
parts that touch keys, amounts, decoys and signing:

- **Decoys** (`wallet/src/decoys.rs`): the mistake above; a limit on rounds; the first block of the distribution; a
  distribution that goes backwards is refused; decoys that are the identity or carry torsion are refused; what the node
  says about the real coin is compared with what the wallet knows; the block number is counted inclusively.
- **Transaction keys** (`wallet/src/send/tx_keys.rs`): the random numbers also depend on the coins being spent; wiped
  from memory after use.
- **Making and signing** (`wallet/src/send`): the same coin twice is refused; keys with torsion and the identity are
  refused; sums are 128 bits wide, where 64 could overflow before; the size of the fee itself is counted exactly; reads
  have limits; comparisons take constant time; debug output shows less.
- **CLSAG** (`ringct/clsag`): the place of the real coin is looked up in constant time while signing; points are kept
  compressed, and bad ones refused.
- **Finding outputs** (`wallet/src/scan.rs`, `extra.rs`): identity keys are skipped; adding up output numbers is checked;
  the extra field is read more strictly.
- **Commitments** (`Commitment::commit`) take constant time. **Hash to point** (`Point::biased_hash`) was written anew.
  This is the one change where a mistake would be fatal and hard to see, so our tests run it, and key images made with it,
  against Monero's own vectors.
- A new wrapper for scalars and points, new address and node interfaces. We don't use the node interface.

The audited version plus only the fixes would be code that nobody has run or reviewed as a whole. So we stay on the
released one.

**The audit's findings:** reading without a limit: fixed in 0.2.0, and we check sizes before. Variable-time functions:
documented there; see issue 192 below. Multisig: not compiled in. Keccak for a stream of numbers: no effect here. Mixed
ways of failing: better in 0.2.0, and any panic ends the engine for good. Missing notes on the cofactor: documented there;
we refuse such points ourselves. Few hostile tests: ours are in `engine/tests/hostile_input.rs`.

**Issue 192** (the place of the real coin influences how long some steps take): open. It would take a program on the same
device that measures the engine precisely. The place is a secret of one payment, not a key.

**Pull request 220**, not in 0.2.0: random numbers that also depend on the recipients. Ours do, see above, and tests sign
with random bytes that repeat (`test/nonces.test.ts`). An identity key in an address: our address reader
refuses it. Zero keys: refused. An identity mask in CLSAG: happens by chance once in 2²⁵², and would fail its own check.

## What is checked before you get a payment

`src/check.ts` shares no code with the engine. It reads the finished bytes and requires:

- one output pays exactly the asked address and amount (the hidden amount and its commitment both open to it), with the
  payment ID it carries;
- the only other output opens with our view key and goes to our main address;
- every coin spent is one we know, with that amount and key image, and hides among 16 different outputs;
- inputs equal outputs plus fee, both as numbers and as commitments on the curve;
- the fee is at most 0.1 XMR and at most 20 times the usual rate, there is no time lock, and not one byte is left over.

It doesn't check the ring signatures and range proofs. The engine does, and a wrong one is refused by the network, so
nothing would be lost. It can't tell good decoys from bad ones either: that is about privacy, not money.

## Who could do harm, and how far they get

- **One bad node** can't show money that isn't there, hide a payment, or change decoys: two have to say the same, also about
  whether an output is locked, and blocks are proven by their hashes. If two differ, others are asked. It can be slow, and it can
  refuse. With only two nodes, one that lies stops the payment; which output is the coin it doesn't learn.
- **Two bad nodes together**, when `votes` is 2, can show a false history. That can hide coins or make a payment fail. It
  can't take money, change a recipient or raise the fee past its limit: the keys and the check are in the browser.
- **`connect` counts addresses, not people.** Two nodes of one operator can agree on a lie, as in the point above.
- **Whoever gives you `chain` and the saved state** (a server, say) has the power of all nodes together, and sees the
  wallet's coins and balance.
- **Whoever gives you proofs** for `syncAt` can leave transactions out, so that coins are missing until `sync`. They can't
  make up a coin, its amount or its block. One number has no proof: how many outputs of the block came before the
  transaction. If it is wrong, the coin gets a wrong position in the chain; when decoys are fetched, the output at that
  position isn't the coin, and the payment stops before anything is signed.
- **Whoever makes claims** can make a payment slower or fail, by naming money that isn't there. Nothing is spent on their word.
- **Whoever keeps the copy** of output counts for `past` can only spoil it. The nodes are asked for the newest part with
  the total before it, and if the two don't add up, nothing is used. A copy that is wrong inside and right in total could
  make decoys worse, or a coin's position wrong, which stops the payment as above. So compare several nodes before keeping it.
- **Whoever can change the page** can take the keys. Nothing in a web page can prevent that.
- **A damaged or swapped engine file** isn't run.

What nodes learn: groups of outputs that each hide one coin, which key images are about to be spent, and the address the
questions come from. Not the keys, the wallet's address or the amounts. When a coin turns out to be spent elsewhere, they
are asked about all the wallet's coins at once, and can tell that those belong together. Whoever collects proofs from
nodes should ask for whole blocks, so that a node doesn't learn which transaction it was. [Decoys](#decoys-stay-the-same) says
when a coin can still get a second group.

## Limits

- No outside audit. Every review so far was made by an AI.
- **The same recovery words in two places** (two devices, two apps, two shops) don't know of each other. Both can pay the same
  bill, with different coins, and nothing here can prevent that. Each also gives a coin its own decoys, which can show nodes the coin.
- Only account 0, one recipient, no multisig, no hardware wallets, no view-only wallets.
- Payments before the state's first block aren't found. For restored words, start early enough.
- `sync` takes time and data: a month takes 6 to 7 minutes and about 800 MB on a fast computer, and about 20 minutes with
  a phone's speed. Nearly all of the time is curve arithmetic, for every output in the chain.
- After `syncAt` coins it wasn't told of are missing. It also can't notice that somebody paid a second time to
  the same one-time key; only one of the two can be spent, and the second is then refused as spent.
- At most 120 coins in one payment.
- The state grows with unspent coins, about 1 KB each. Someone could send thousands of tiny ones to make it large.
- A new block version stops everything with `network_upgraded` until the library and this package support it. That is on
  purpose: nothing is guessed about rules we don't know. Money stays safe, and other wallets can use the same keys.
- **Keys in memory.** `unlock` overwrites the bytes it was given, and `close` the engine's memory and the view key, which is
  needed until then to check payments. JavaScript guarantees no more: strings (recovery words, for
  example) and big numbers can't be overwritten, and the browser may have copied anything. A worker that is stopped without `close`
  leaves its memory to the browser. Run a session in a worker, call `close`, then stop it.
- Never tried on a real phone (we slowed a browser down instead), and never with real money. On stagenet, Monero's public test
  network, 50 payments in a row arrived once each, and the official wallet agreed on the balance to the last unit.

## What we tried as an attacker

Every line is a test, unless it says otherwise.

- Change any byte of a finished payment, add one, cut one off, pay another address, another amount, keep the change,
  spend a coin twice, open a commitment to another amount, take a higher fee, add a time lock.
- As a node: leave out a block, a transaction or an output; send another chain's blocks; lie about decoys, outputs, fees
  and spent coins; send nonsense, too much, or nothing; say every decoy is locked; pretend the chain is longer.
- As a sender: two outputs with the same key (only one can ever be spent), money locked by height or time, a claimed
  amount that isn't there, a broken extra field, 135 tiny coins, a payment ID, change of zero.
- As whoever gives proofs: a transaction changed in any byte, another wallet's, in the wrong block or place, in a block of
  another chain, a wrong number of outputs before it, one left out, one twice, the spending one without the paid one, a
  bent copy of the output counts.
- To find the real coin: change the amount, let blocks pass, close and reopen, let a payment fail; as one node, call decoys or the
  coin locked. Repeat the random numbers.
- With a lying engine: about 30 kinds of sound transactions that do something else, for each of five payments, and 150 random ones.
- With claims: more money than there is, coins that don't exist, another coin's key, another wallet's payment, a block taken
  back, a coin spent meanwhile. An arrangement used twice, for another payment, too late, or on another chain.
- As the network: take blocks back, forget a sent payment, accept it and lose the reply, bring new rules.
- As another device with the same words: spend a coin first; spend it at the same time.
- With the file: flip one bit; use another version.
- With keys: another wallet's, zero, not a number below the group's order. Addresses with torsion or the identity.
- By reading, without a test: whether an error message or the state could hold a key (no); whether a coin's saved
  data could be bent to sign something else (the engine recomputes its key, and the check compares the amount).
