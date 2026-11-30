# AGENTS.md

Product repository for Codepunk (`codepunk-protocol <- codepunk-core <- codepunk-cli`).

## Commands

- Typecheck: `pnpm run typecheck`
- Lint: `pnpm run lint`
- Format check: `pnpm run format:check` (fix with `pnpm run format`)
- Repo contract check: `pnpm run check`
- Targeted tests: `node --test tests/<area>.test.mjs`
- Build & built check (when manifests, bundling, CLI entry points, or built-CLI tests change): `pnpm run build && node scripts/check-repo.mjs --require-built`
- Full release verification (release commits only; see `docs/RELEASING.md`): `pnpm run verify`

## Boundaries

- `codepunk-cli` does not implement policy or execute tools directly.
- Work only within the active task; do not add unrequested behavior.
- Do not create Git commits or push unless explicitly authorized.
- Use English and Conventional Commits (`type(scope): summary`, no co-author trailers) for commits and repository-facing docs.
- Do not add runtime dependencies without license and maintenance review.
- Windows support claim is limited to Windows 10 22H2 (build 19045+) x64 and Windows 11 x64; never claim ARM64, older builds, or unverified OS behavior.

## Data compatibility

- Every release must read persisted data written by earlier releases; key compatibility on each store's format version, never on Codepunk, Pi, or `srt` package versions.
- Changing a persisted shape requires bumping its format version, keeping readers for older versions, adding a compat fixture and negative control, and rejecting newer unknown versions without rewriting them.
- Do not remove or rename a config key without a deprecation entry, and never edit `tests/fixtures/compat/` to make a test pass.

## Verification

- Report which checks ran and which did not; never call a targeted run a full verification.
- Every check needs a negative control that proves it can fail.
