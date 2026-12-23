# Local agent guidance

- Keep the existing runtime source and semantics unchanged unless the task explicitly requires a behavioral change.
- New domain code lives under `src/<domain>/` and must follow `docs/architecture-boundaries.md`; cross-domain imports go through the target domain's `index.*` public API.
- Root `*.mjs` files are frozen legacy modules. Do not add new root modules and do not expand the exact legacy registry in `docs/architecture-policy.json` with wildcards.
- Run `npm run architecture:test` for the negative fixtures and `npm run architecture:check` for the repository ratchet. Never hand-write or hand-edit `docs/architecture-baseline.json`; refresh only for reviewed removals; PR CI refuses new exceptions compared with its base.
- Do not add inline suppressions or broad baseline entries to hide cycles, computed imports, process launch sites or direct `store.db` access. The repeatable procedure is recorded in `.claude/skills/architecture-boundaries/SKILL.md` and `docs/architecture-boundaries.md`.
