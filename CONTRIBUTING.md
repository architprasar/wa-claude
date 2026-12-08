# Contributing

```bash
npm install
npm run check          # typecheck, lint, tests, build
npm test
npm run dev -- status  # run from source
```

Use a scratch data directory so you never touch your real one:

```bash
WA_DATA_DIR=/tmp/wa-dev npm run dev -- doctor --offline
```

## Releasing

Bump `version` in `package.json` and `src/version.ts` together, then `npm publish`. `prepublishOnly` runs every check, and only `dist/`, `drizzle/` and the docs are shipped.

## Rules

- Read chat content only through `AccessGate`. Never query `messages.body` elsewhere for display or model input.
- A new Claude tool needs a `z.strictObject` schema with no group parameter, an access level, a timeout, and tests. Never add tools for files, shell, code execution or network access.
- Never log or audit message bodies or secrets.
- Print anything from WhatsApp or the model through `clean`, `cleanLine` or `block`.
- Permission changes need a test showing the denied case.

## Tests

Tests are deterministic and offline. `tests/helpers.ts` provides `FakeLlm` and `FakeTransport`; `tests/anthropic.test.ts` runs the real SDK over a fake network.

## Schema changes

Edit `src/db/schema.ts`, then `npm run db:generate` and commit the new files in `drizzle/`. For SQL Drizzle cannot express (such as FTS5), use `npx drizzle-kit generate --custom`.

## Manual verification

These need real accounts and are not covered by tests: scanning the QR, receiving live messages, sending an approved message, and real Claude answers. Check them after upgrading Baileys or the Anthropic SDK, preferably with a test account and group.
