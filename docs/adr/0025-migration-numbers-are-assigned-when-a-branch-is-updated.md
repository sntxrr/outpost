---
status: accepted
---

# Migration numbers are assigned when a branch is updated

Migrations keep sequential goose numbers (`internal/db/migrations/000NN_<name>.sql`) so every install applies them in the same order. Concurrent branches each take the next free number on their base, so two PRs often pick the same one, or a branch picks a number `main` takes first. The filenames differ, so git merges both without a conflict, and the clash used to surface late as a hand-made integration commit ("Integrate Contact Groups with schema 29").

## Decision

- **A migration's number is provisional until it lands on `main`.** A branch takes the next free number on its base. Whenever a branch merges `main` and a new migration collides with a number `main` already took, renumber the branch's new migrations to the numbers after `main`'s highest (keeping their order), update any remaining references, and regenerate sqlc (`go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`).
- **Tests refer to migrations by name.** Upgrade tests build their older schema with `testutil.MigrationsBefore(t, "<name>")` and read the expected backup version from `testutil.MigrationVersionBefore`, so a renumber needs no test edits.
- **CI catches what git misses.** `TestMigrationNumbersUniqueAndContiguous` fails when two migrations share a number or a number is skipped. It runs in local checks and again in the PR's CI run ([ADR-0024](0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md)), where a PR whose branch picked up a same-numbered migration from `main` fails it; the author renumbers and pushes.

## Considered options

- **Timestamp versions with goose's out-of-order mode.** Rejected: two installs that upgrade at different times could apply the same migrations in different orders, so a schema could depend on when an install happened to update. Sequential numbers give every install one order.
- **Literal migration numbers in tests.** Rejected: hard-coding migration filenames or bare version numbers in upgrade tests makes renumbering after a merge slow and error-prone, so tests refer to migrations by name instead.
