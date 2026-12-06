# mailcrawl

Local Himalaya-backed incremental email indexing and hybrid search CLI (SQLite FTS5 + LanceDB vector search).

## Rules

- Code is the source of truth; do not treat prose docs as evidence.
- Keep `mailcrawl` independent of `AutoRAG` — AutoRAG invokes it as an external CLI.
- Run `npm run typecheck && npm test` before finishing changes.

## No Code Comments

- **Do not write code comments** (`//`, `/* */`, `#`, docblocks, inline explanations, section banners, change history, or `TODO` notes). Let clear names, small functions, and types speak for themselves.
- Put rationale, design context, and change history in commit messages or PR descriptions, never in source files.
- Only exception: machine-consumed directives strictly required by tooling or compilers (e.g., `@ts-expect-error`, `eslint-disable`, license headers).
