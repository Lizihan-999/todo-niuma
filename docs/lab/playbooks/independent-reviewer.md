# Expert Playbook: `independent-reviewer`

- **Capacity Policy**: `<= 15 entries` | `<= 8192 bytes` | Pinned `P0` never auto-evicted; `P1/P2` rolling eviction
- **Mutation Gate**: Read-only to direct `write_file`/`edit_file`; commit verified AST-anchored heuristics only via `node .agents/hooks/playbook_commit.mjs`
