# Security

**No outside audit has been done.** The package has only been used with worthless test coins.

## Report a problem

Please report it privately, not in a public issue: on the project's page, under *Security*, choose *Report a vulnerability*.

Say which version you used and how to see the problem. A failing test is best. Never send real keys, recovery words or
wallet files; use throwaway ones on stagenet or a private network.

There is no reward programme.

## What counts

- A way to get a key, or part of one, out of the package.
- A payment that isn't what was asked for, or a fee above the limit, that gets past the check.
- Money shown that isn't there.
- A way for a node to learn which coin is spent.
- An `engine.wasm` that the source doesn't build.

[DESIGN.md](DESIGN.md) lists limits we know of. A way around them, or a worse effect than described, counts too.

## Versions

Only the newest version gets fixes. When Monero changes its rules, older versions stop with `network_upgraded` instead of guessing.
