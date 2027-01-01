/** Makes `dist/`, what the published package runs: the same code as `src/`, as JavaScript with types, not minified. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Only pnpm puts `publishConfig.exports` in place. Packed by npm, the package would point to files it doesn't contain.
if (process.argv.includes("--for-pack") && !process.env.npm_config_user_agent?.startsWith("pnpm/")) throw new Error("Pack this with pnpm.");

const hash = createHash("sha256").update(readFileSync(join(root, "engine.wasm"))).digest("hex");
if (!readFileSync(join(root, "src/engine-hash.ts"), "utf8").includes(`"${hash}"`)) throw new Error("engine.wasm isn't the file in src/engine-hash.ts. Run engine/build.sh.");

rmSync(join(root, "dist"), { recursive: true, force: true });
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
execFileSync(process.execPath, [tsc, "--project", join(root, "tsconfig.build.json")], { stdio: "inherit" });
