# AGENTS.md

Product repository for Codepunk (`codepunk-protocol <- codepunk-core <- codepunk-cli`).

## Commands

- `pnpm run check` validates every structural claim in this file and in `docs/`.
- Day-to-day: `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`, then `node --test tests/<area>.test.mjs`.
- Build or CLI-surface changes: `pnpm run build && node scripts/check-repo.mjs --require-built`.
- Release commits: `pnpm run verify`.
- `docs/DEVELOPMENT.md` is the reference for rules, tiers, and CI.

## Boundaries

Only judgment that no check can settle is listed here. Everything else is
enforced by `pnpm run check`, ESLint, TypeScript, or a test.

- `codepunk-cli` does not implement policy or execute tools directly.
- Work only within the active task; do not add unrequested behavior.
- Do not create Git commits or push unless explicitly authorized.
- Do not add runtime dependencies without license and maintenance review.
- Windows support claim is limited to Windows 10 22H2 (build 19045+) x64 and Windows 11 x64; never claim ARM64, older builds, or unverified OS behavior.
- Every check needs a negative control that proves it can fail; a check that cannot fail is not evidence.
- Report which checks ran and which did not; never call a targeted run a full verification.

## Data compatibility

- Every release must read persisted data written by earlier releases; key compatibility on each store's format version, never on Codepunk, Pi, or `srt` package versions.
- Changing a persisted shape requires bumping its format version, keeping readers for older versions, adding a compat fixture and negative control, and rejecting newer unknown versions without rewriting them.
- Never edit `tests/fixtures/compat/` to make a test pass.
