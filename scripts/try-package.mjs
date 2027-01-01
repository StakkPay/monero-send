/**
 * Packs the package twice, compares, lists what is in it, then installs it in an empty folder and uses it there as anyone
 * else would: with its types, and in Node without a compiler.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "monero-send-package-"));
const run = (program, args, cwd) => execFileSync(program, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function pack(name) {
  const folder = join(work, name);
  mkdirSync(folder);
  run("pnpm", ["pack", "--pack-destination", folder], root);
  return join(folder, readdirSync(folder)[0]);
}

const PROGRAM = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connect, Engine, MoneroError, MoneroSession, newState, readAddress, type Prepared } from "monero-send";
import { agreed, type Chain } from "monero-send/nodes";

const bytes = new Uint8Array(readFileSync(fileURLToPath(import.meta.resolve("monero-send/engine.wasm"))));
const engine: Engine = await Engine.start(bytes);
await assert.rejects(Engine.start(bytes.slice(1)), (error: unknown) => error instanceof MoneroError && error.code === "engine_damaged");
// The Monero project's donation address.
const address = "888tNkZrPN6JsEgekjMnABU4TBzc2Dt29EPAvkRxbANsAnjyPbb3iQ1YBRk1UXcdRsiKc9dhwMVgN5S9cQUiyoogDavup3H";
assert.equal(readAddress(address, "mainnet").kind, "subaddress");
const chain: Chain = connect(["http://127.0.0.1:1", "http://127.0.0.1:2"]);
const session = MoneroSession.start({ engine, chain, network: "mainnet", address, state: newState(1) });
await assert.rejects(session.sync(), (error: unknown) => error instanceof MoneroError && error.code === "nodes_disagree");
const payment: Prepared | null = null;
assert.equal(typeof agreed, "function");
session.close();
console.log("installed, typed, started", payment ?? "");
`;

try {
  const [one, two] = [pack("one"), pack("two")];
  if (sha256(one) !== sha256(two)) throw new Error("Packed twice, and the files differ.");
  console.log(run("tar", ["-tzvf", one], work).trimEnd());
  console.log(`${readFileSync(one).length} bytes, SHA-256 ${sha256(one)}, the same twice`);

  const user = join(work, "user");
  mkdirSync(user);
  writeFileSync(join(user, "package.json"), JSON.stringify({ name: "user", private: true, type: "module", dependencies: { "monero-send": `file:${one}` } }));
  run("pnpm", ["install", "--ignore-workspace", "--prefer-offline", "--ignore-scripts"], user);
  writeFileSync(join(user, "program.ts"), PROGRAM);
  // This package's own compiler and Node types, so that nothing else has to be fetched.
  const require = createRequire(import.meta.url);
  const types = dirname(dirname(require.resolve("@types/node/package.json")));
  for (const resolution of [["NodeNext", "NodeNext"], ["ESNext", "Bundler"]]) {
    run(process.execPath, [join(dirname(require.resolve("typescript/package.json")), "bin/tsc"), "--strict", "--target", "es2022", "--lib", "es2023,dom", "--module", resolution[0], "--moduleResolution", resolution[1], "--typeRoots", types, "--types", "node", "program.ts"], user);
    console.log(run(process.execPath, ["program.js"], user).trim(), resolution[1]);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
