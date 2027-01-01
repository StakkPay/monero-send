<p align="center">
  <a href="https://stakk.cc"><img src=".github/images/banner.webp" alt="monero-send by Stakk: send Monero from a web page. The keys stay there." width="100%" /></a>
</p>

<p align="center">
  <a href="LICENSE"><img src=".github/images/badge-license.webp" alt="MIT license" height="28" /></a>
  <a href="src/index.ts"><img src=".github/images/badge-typescript.webp" alt="TypeScript" height="28" /></a>
  <a href="DESIGN.md#what-does-the-work"><img src=".github/images/badge-webassembly.webp" alt="WebAssembly" height="28" /></a>
  <a href="#how-it-works"><img src=".github/images/badge-server.webp" alt="No server" height="28" /></a>
  <a href="AUDIT.md"><img src=".github/images/badge-audit.webp" alt="Not audited yet" height="28" /></a>
</p>

<p align="center">
  <a href="#example">Example</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="DESIGN.md">Design and threat model</a>
  &nbsp;·&nbsp;
  <a href="AUDIT.md">For auditors</a>
  &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a>
</p>

# monero-send

Send Monero from a web page, without handing your keys to anyone. Made by [Stakk](https://stakk.cc).

You give it a wallet's keys and a few Monero nodes. It finds the wallet's coins, builds and signs a payment, checks the
finished payment with separate code, and hands you the bytes to send. Everything happens in the browser (or in Node). It has
no server and never sends anything by itself.

> [!WARNING]
> **This has had no outside audit.** It was reviewed with the help of AI, and has never moved real money. It has worked on
> Monero's test networks. Don't trust it with more than you can lose.

## How it works

<img src=".github/images/how-it-works.webp" alt="Monero nodes answer, and two have to agree. Your page holds the keys, finds the coins, builds and signs the payment, and checks it. Out comes a signed payment: save it first, then send it to a node." width="100%" />

**No payment is handed over unchecked.** Code that shares nothing with the signing engine reads the finished bytes and requires that:

| Part | What has to be true |
| --- | --- |
| **Recipient** | One output pays exactly the address and amount you asked for |
| **Change** | The only other output goes back to your own wallet |
| **Coins** | Every coin spent is yours, and hides among 16 different outputs |
| **Sum** | What goes in equals what comes out plus the fee |
| **Fee** | At most 0.1 XMR, and at most 20 times the usual rate |

The engine is one WebAssembly file that can't reach the network, the page or a clock. The cryptography isn't ours: it is
[monero-oxide](https://github.com/monero-oxide/monero-oxide), and [noble](https://github.com/paulmillr/noble-curves) for the
separate check.

## Example

```ts
import { connect, Engine, MoneroSession, newState } from "monero-send";

// Put node_modules/monero-send/engine.wasm on your site. Any other file is refused.
const file = await fetch("/engine.wasm");
const engine = await Engine.start(new Uint8Array(await file.arrayBuffer()));

const session = MoneroSession.open({
  engine,
  network: "stagenet",
  // Run by different people. Two have to agree, so a third keeps you going when one is down.
  chain: connect(["https://node-one.example", "https://node-two.example", "https://node-three.example"]),
  address,                    // the wallet's main address
  keys: { spendKey, viewKey }, // 32 bytes each, overwritten once read
  lastAddress: 0,             // the highest subaddress of account 0 given out so far
  state: newState(fromBlock), // a block before the wallet's first payment
});

await session.sync((state, blocksLeft) => save(state)); // reads every block since then
console.log(session.balance().spendable);               // in piconero: 1 XMR is 1_000_000_000_000n

// An amount of null sends everything.
const payment = await session.prepare({ address: recipient, amount: 10_000_000_000n });
await keep(payment);                 // first save it,
await submit(payment.transaction);   // then send it: POST { tx_as_hex } to a node's /send_raw_transaction
session.close();
```

[examples/send.ts](examples/send.ts) is a complete program for Node, and one
of the tests runs it.

### Never pay twice

> [!IMPORTANT]
> The package makes a payment; it doesn't know whether you made one before. That part is yours.

1. Save `payment.transaction` before you send it.
2. If the answer gets lost, send **the same bytes** again, as often as you like. They can only count once.
3. If you have to make a new payment for the same bill, pass the key images of the old one as `mustReplace`. Both then spend
   the same coin, so only one of them can ever go through.
4. Pass the key images of payments that are still under way as `inUse`, so that others leave their coins alone.

## What it does not protect against

- **The same recovery words in two places.** Two devices, apps or shops with the same words don't know of each other. Both can pay
  the same bill, and you have paid twice. Give each its own words.
- **A page that isn't yours any more.** Whoever can run code in your page can take the keys. So can a browser extension or a
  recorder of user sessions.
- **Nodes that work together.** They can hide coins from you, delay you, and see your IP address. They can't take money, change the recipient or
  raise the fee above its limit (0.1 XMR).
- **Losing the memory of decoys.** Each coin is hidden among 15 others. If it is hidden among different ones the next time,
  nodes that saw both groups can tell which coin is yours. Pass `decoys` to remember them on the device; without it that memory ends with the session.
- **Keys left in memory.** Keys are overwritten after use, as far as JavaScript allows. It doesn't allow much for text such as
  recovery words.

It handles one recipient per payment and account 0. There is no multisig, no hardware wallet and no view-only wallet. Reading a month of
blocks takes minutes. [DESIGN.md](DESIGN.md) has the complete list, the threat model, and how nodes are kept honest.

## What you can import

| Import | What it does |
| --- | --- |
| `Engine.start(bytes)` | Starts the signing engine. |
| `connect(addresses, options?)` | Asks Monero nodes, and believes what two of them say alike. Give it three or more. |
| `MoneroSession` | One wallet: `sync`, `balance`, `prepare`, `close`. `start`, `look`, `arrange` and `unlock` do most of the work before the keys are needed. |
| `newState`, `readState`, `coinsOf` | What was found so far. It holds no keys, and is JSON you can save. |
| `readAddress(text, network)` | Reads and checks an address. |
| `readTransaction`, `checkTransaction` | Reads a finished transaction, and proves what it pays. |
| `MoneroError` | Every refusal, with a `code` to act on. |
| `monero-send/nodes` | Parts for your own way to the nodes, for example through a server. |
| `monero-send/engine.wasm` | The engine file. |

Types come with the package.

## Development

You need Node 22, [pnpm](https://pnpm.io), and [Rust](https://rustup.rs) for the engine. The network tests also need the official `monerod` and
`monero-wallet-rpc` ([getmonero.org](https://www.getmonero.org/downloads/)). They start a private network on your computer,
and the official wallet has to agree with every result.

```sh
pnpm install
pnpm types
pnpm test:offline                 # no network, seconds
pnpm test:engine                  # the engine against Monero's own vectors, and hostile input
MONEROD=… MONERO_WALLET_RPC=… pnpm test   # everything, some minutes
pnpm test:package                 # packs it, installs the result in an empty folder, and uses it
```

**Reproducible build.** The compiler and every dependency are pinned. `pnpm engine:check` builds `engine.wasm` and compares it with
the one here, byte for byte. If yours differs, please report it.

Found a security problem? Please read [SECURITY.md](SECURITY.md) first.

## License

[MIT](LICENSE). `engine.wasm` contains other people's work; their licences are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The icons are from [Lucide](https://lucide.dev) ([ISC](.github/images/LUCIDE-LICENSE)).

---

<p align="center">
  <a href="https://stakk.cc">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/images/stakk-white.svg" />
      <img src=".github/images/stakk-ink.svg" alt="Stakk" width="130" />
    </picture>
  </a>
</p>

<p align="center">
  Made by <a href="https://stakk.cc">Stakk</a>, where sellers get paid straight to their own accounts.
  <br />
  Not affiliated with the Monero Project.
</p>
