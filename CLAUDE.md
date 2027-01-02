# Conventions

This repository is public. Everything committed here can be read by anyone.

## Language and content

- English only: code, comments, docs, commit messages and PRs.
- Never commit secrets: no tokens, keys, passwords, connection strings or real device tokens, not even in examples or tests. Examples use obviously fake values.
- No references to private repositories, internal projects or internal infrastructure.

## Git workflow

- Never push to `main`. All changes go through pull requests.
- Push and open a pull request without asking, and follow CI until it is green. Fix errors yourself.
- Never merge yourself. The user merges all pull requests.
- Never create tags or publish unless the user asks for it.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`, `refactor:`).

## Contracts

- The API contract lives in `contracts/v<N>/` as JSON Schema (draft 2020-12). It is the single source of truth for both the plugin and the server.
- Contracts are versioned. Once v1 is released it is never changed incompatibly. Breaking changes go to a new version (`contracts/v2/`, `/v2/` endpoints) next to v1, and v1 keeps working.
- Compatible changes: new endpoints, new optional request fields, new response fields. Requests are strict (`additionalProperties: false`), responses are open.
- Every schema has valid and invalid examples in `contracts/v<N>/examples/<schema>/{valid,invalid}/`. Add examples with every schema change. `npm test` and `npm run format:check` must pass.
- Values are in SI units, as Signal K delivers them. Only `vessels.self` is ever sent.

## Code quality

- Reuse before adding: extend existing code, schemas and shared definitions (`common.schema.json`) instead of duplicating them.
- Keep dependencies minimal.
- Remove dead code, unused files and temporary test code. Do not leave commented-out code.
