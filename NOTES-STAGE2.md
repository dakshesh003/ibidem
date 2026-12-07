# Stage 2 notes

Verified in the build sandbox (offline): `tsc --strict` typecheck, build, 90 tests.
Tests there ran through a throwaway shim mapping `vitest` onto `node:test`; the shim is NOT in this archive.
NOT run: eslint, prettier, GitHub Actions, Docker sandbox, real vitest, ajv 8.

First steps:
pnpm install
pnpm ci # typecheck, lint, format check, tests, core line budget
pnpm dev --set sandbox.backend='"local"'
