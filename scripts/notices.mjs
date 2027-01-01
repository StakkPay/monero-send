/**
 * Writes THIRD_PARTY_NOTICES.md: the licence texts of everything compiled into engine.wasm, as those licences demand.
 *
 *   node scripts/notices.mjs          write it
 *   node scripts/notices.mjs --check  fail unless the committed file is what comes out
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cargo = (...args) => execFileSync("cargo", args, { cwd: join(root, "engine"), encoding: "utf8", maxBuffer: 2 ** 28 });
const TARGET = "wasm32-unknown-unknown";

/** Whoever may choose takes the first of these that is offered. */
const CHOICES = ["MIT", "BSD-3-Clause", "Zlib"];
/** Files for each choice, best first. Crates name them differently. */
const FILES = { MIT: [/^LICENSE-MIT/i, /^LICENSE[-.]MIT/i, /^MIT-LICENSE/i, /^LICENSE(\.(md|txt))?$/i, /^COPYING$/i], "BSD-3-Clause": [/^LICENSE/i], Zlib: [/^LICENSE/i] };

// Leaves out what only runs while compiling.
const linked = new Set(cargo("tree", "--locked", "--target", TARGET, "-e", "normal,no-proc-macro", "--prefix", "none", "-f", "{p}").split("\n").filter(Boolean).map((line) => line.split(" ").slice(0, 2).join(" ")));
const { packages } = JSON.parse(cargo("metadata", "--locked", "--format-version", "1", "--filter-platform", TARGET));

const texts = new Map();
const rows = [];
for (const { name, version, license, manifest_path: manifest, source, repository } of packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
  if (!source || !linked.has(`${name} v${version}`)) continue;
  const offered = license.split(/ OR |\//);
  const choice = CHOICES.find((one) => offered.includes(one));
  if (!choice) throw new Error(`${name} ${version} is under "${license}". Read it before going on.`);
  const folder = dirname(manifest);
  const files = existsSync(folder) ? readdirSync(folder) : [];
  const file = FILES[choice].map((pattern) => files.find((one) => pattern.test(one))).find(Boolean);
  if (!file) throw new Error(`${name} ${version} comes without the text of ${choice}.`);
  const text = readFileSync(join(folder, file), "utf8").replaceAll("\r\n", "\n").trim();
  rows.push(`| ${name} | ${version} | ${license} | ${choice} | ${repository ?? ""} |`);
  texts.set(text, [...(texts.get(text) ?? []), name]);
}

const rust = readFileSync(join(root, "scripts/rust-notice.txt"), "utf8").trim();
const out = `# Third-party notices

\`engine.wasm\` contains compiled code of the packages below. Where a package offers several licences, the column "used" names
the one taken here. This file is written by \`scripts/notices.mjs\`.

\`@noble/curves\` and \`@noble/hashes\` (MIT, Paul Miller) aren't in this package. They are installed beside it, with their own
licence files.

| Package | Version | Licence | Used | Source |
| --- | --- | --- | --- | --- |
${rows.join("\n")}

${[...texts].map(([text, names]) => `## ${names.join(", ")}\n\n\`\`\`text\n${text}\n\`\`\``).join("\n\n")}

## Rust's standard library

\`\`\`text
${rust}
\`\`\`
`;
const file = join(root, "THIRD_PARTY_NOTICES.md");
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== out) throw new Error("THIRD_PARTY_NOTICES.md is out of date. Run scripts/notices.mjs.");
  console.log(`THIRD_PARTY_NOTICES.md is up to date: ${rows.length} packages`);
} else {
  writeFileSync(file, out);
  console.log(`${rows.length} packages, ${texts.size} different texts`);
}
