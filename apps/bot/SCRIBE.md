# Scribe fork — builder rules

Rules for anyone (builder or AI) working on this fork. Work order: jameshiller/scribe issue (#13) and its newest comments. Supervisor comments on that issue override everything here.

## Branch and pushing

- Work only on `scribe-integration`. Sync first: `git fetch origin`, move to newest `origin/scribe-integration`, tree must be clean.
- Every push: fetch, rebase onto `origin/scribe-integration`, then `git push origin HEAD:scribe-integration`.
- Never push to `main`/`master`/`next`. Never force-push. Never open PRs.
- Commit as the builder: `opencode <opencode@localhost>`, set repo-locally. One commit per work-order item.
- No auto-close keywords in commit messages: never put `#N` directly after close/fix/resolve (any tense), even in prose. Write `(issue #N)`.

## Gate (no CI in this repo)

From the repo root:

- `pnpm -F bot exec tsc --noEmit -p .`
- `pnpm -F bot lint`

Pass = **no new** errors versus the baseline. Errors that already exist at baseline are not the builder's: report their count, never "fix" them.

Baseline at `d4cd52e` (recorded 2026-12-02, after the setup below): **3 tsc errors** (all in `node_modules` type declarations: two `Intl.ListFormat` lib mismatches from `@formatjs/ecma402-abstract`, one missing `@vercel/node` in `slash-create`) and **35 lint errors + 2 warnings** (pre-existing prettier/style issues in the bot's scribe code).

## Nevers

- No deploys, no touching production, CT105, the Craig host, LiteLLM or the NFS share.
- Never run anything that talks to Discord, Redis or a database: no `sync`, `sync:dev`, `dev`, `start`, `start:sharding`, `db:*`, `prisma`, `run-task`. Do not run the bot.
- The operator (Hermes) is the only one who runs `sync` (`slash-up sync`) and deploys. New slash commands are not live until the operator syncs; note that for the operator and stop.
- Never commit `.env` or any token.
- No new dependencies without a `DEPENDENCY:` line in the work-order comment; never `curl | sh`.
- Never close issues, never create tags, never shrink `.gitignore`.

## Test-env setup (repo-local only)

No `pnpm` binary on PATH here; use corepack, which pins `pnpm@12.1.0` per the `packageManager` field (cache in `~/.cache/node/corepack`):

1. `corepack pnpm install --frozen-lockfile --ignore-scripts`
2. `corepack pnpm -F @craig/db run generate` (Prisma → Kysely types into `.kysely/`, gitignored)
3. `corepack pnpm --filter '@craig/bot^...' run build` (workspace deps into `dist/`, gitignored; needed for tsc to resolve `@craig/*`)

All install output stays in the repo or the user's own caches; nothing system-wide.

## Decisions

- C0 (2026-12-02): `--ignore-scripts` used for `pnpm install`: this box has no C compiler, and the `erlpack` and `@discordjs/opus` install scripts fail building native addons. Neither is needed for the tsc/lint gate (runtime voice codecs only); no dependencies added or removed.
- C0 (2026-12-02): `turbo run build` fails here ("Unable to find package manager binary" — no `pnpm` on PATH for turbo's spawn), so workspace deps are built with pnpm's own topological `--filter '@craig/bot^...' run build` instead. Same scripts, correct order.
- C0 (2026-12-02): baseline recorded after steps 1–3 above, not before: without the generated Kysely types and built `@craig/*` dists, tsc reports hundreds of bogus "Cannot find module" errors that would mask real new ones.
- C0 (2026-12-02): `.gitignore` untouched — `node_modules/`, `.pnpm-store/`, `dist/` and `.kysely/` were already ignored and nothing else showed up untracked.
- B1 (2026-12-02): used a `thread` **sub-command group** (`/campaign thread close|reopen|rank`), not the `thread-close`/`thread-reopen`/`thread-rank` fallback — slash-create supports `SUB_COMMAND_GROUP` alongside the existing flat subcommands, so the spec's first-choice layout fits. The group name `thread` and its `thread` autocomplete option coexist (not siblings).
- B1 (2026-12-02): close/reopen/rank gate is a new `canActOnThreads` helper (any registered player in `campaign.players`, a GM, or a server admin) — deliberately wider than the GM-or-admin `canManageCampaign`, per James. `/campaign threads` listing has no gate (any member may read).
- B1 (2026-12-02): the close/reopen/rank confirmation reads the thread text back from the threads endpoint (`status=all`) by id rather than trusting the write response body, so the "Closed:/Reopened:/Now major:/Now minor:" text is current and independent of the endpoint's response shape. Autocomplete is read-only (open threads for close/rank, recently closed for reopen); the permission gate stays in `run()`.
- B1 (2026-12-02): new `campaign` option descriptions use double quotes (prettier's avoidEscape for the embedded apostrophe) so the additions add no new lint errors. The 35 pre-existing prettier/import-sort errors and 2 warnings in the bot's scribe files were left untouched (gate = no new errors, never fix the baseline). Commands are not live until the operator runs `sync` (not run here).
