# Changelog - Agent Sync Hooks

## 2026-12-15 — [feature]: Install provider compaction hooks

- Add manifest-driven PreCompact and PostCompact commands and preserve legacy SessionStart dispatchers.
- Verify isolated install, repair, unlink and stale-checkout cleanup against existing provider configs.
- Related acceptance criteria AC-002, AC-003, AC-007 and AC-009.

## 2026-06-30 — [feature]: Implement hook sync

- **Type:** Feature
- **Spec modified:** Yes (status to Implemented)
- **Code modified:** `src/services/agent-sync-hooks.ts`, `src/commands/hook.ts`, `src/commands/sync.ts`, `src/cli.ts`, `tests/services/agent-sync-hooks.test.ts`, `tests/commands/agent-sync-cli.test.ts`, `README.md`, `.agent-sync/skills/cc-hub/SKILL.md`
- **AC impacted:** AC-001, AC-002, AC-003, AC-004, AC-005, AC-006, AC-007, AC-008
- **Author:** Codex

## 2026-06-30 — [feature]: Initial spec and plan

- **Type:** Feature
- **Spec modified:** Yes (initial feature)
- **Code modified:** none
- **AC impacted:** AC-001, AC-002, AC-003, AC-004, AC-005, AC-006, AC-007, AC-008
- **Author:** Codex
