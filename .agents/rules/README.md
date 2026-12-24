---
trigger: always_on
---

# 🤖 Agent Instructions & Workspace Entry

Welcome! This directory contains the consolidated workspace guidelines for Jasper. Review these instructions to align with project standards.

## 🧭 Navigation Index

- [Project Overview](overview.md) - Tech stack, codebase structure, architecture details, and project roadmap.
- [Development Standards](development.md) - Guardrails, TypeScript guidelines, code styles, and common workflows.
- [Plugin Development](plugins.md) - Manifest format, sandbox boundaries, and security rules for plugin development.
- [Issue Workflow](workflow.md) - Onboarding rules, GitHub issue lifecycle, templates, and execution protocols.
- **Git, Worktrees, and PR Operations**: Managed via `/git-worktree-ops` (from `agyis-harness`); use the `agyis-harness` `code-review` skill for delta code reviews.

## ⚡ Core Agent Directives

1. **Safety First**: Never commit directly to `main` or `master`. Execute `pnpm audit` before updates. Stop execution immediately on command errors.
2. **Context Integrity**: Keep all documentation, rules, and tests updated as code changes.
3. **No Placeholders**: Do not write stub/placeholder logic. Write complete, functional implementations.
