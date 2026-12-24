<!-- Added by AGYIS-HARNESS -->

<!-- SPDX-License-Identifier: MIT -->

> Inherits universal invariants PSL-INV-001 through PSL-INV-008 from the active global Agyis plugin rules.

## Explicit Project Command Dictionary

_Explicit CLI palettes yield 10x lower human intervention rates:_

```bash
# ◆ Project Verification & Native Toolchain
pnpm test                                      # Run complete project test suite
pnpm build                                     # Build project artifacts
pnpm lint                                      # Code quality & linting checks
pnpm dev                                       # Start local development server
pnpm start                                     # Launch production runtime
pnpm format                                    # Code style & formatting
pnpm typecheck                                 # Static type checking
pnpm clean                                     # Clean build artifacts & caches
pnpm quick-start                               # Execute quick-start
pnpm env:pull                                  # Execute env:pull
pnpm env:push                                  # Execute env:push
pnpm deploy:commands                           # Execute deploy:commands
pnpm prod:build                                # Execute prod:build
pnpm prod:start                                # Execute prod:start
pnpm prod:preview                              # Execute prod:preview
pnpm mcp:inspect                               # Execute mcp:inspect
pnpm mcp:sync                                  # Execute mcp:sync
pnpm skills:sync                               # Execute skills:sync
pnpm skills:check                              # Execute skills:check
pnpm ci:package-verify                         # Execute ci:package-verify
pnpm format:plugins                            # Execute format:plugins
pnpm lint:plugins                              # Execute lint:plugins
pnpm prepare                                   # Execute prepare

# ◆ Project Verification & Agyis Quality Gates
agyis test --diff                              # Run fast targeted tests for uncommitted changes
agyis test --full                              # Run complete project verification suite

# ◆ Environment Diagnostics, Auto-Healing & Hygiene
agyis doctor                                   # Audit 3-tier runtime matrix, hooks & DB port collisions
agyis status                                   # Print harness health, active hooks, horizon & telemetry
agyis clean [-f]                               # Clean stale checkpoints, dead worktrees & scratchpads

# ◆ Skills, Rules, Role Playbooks & Cockpit Routing
agyis skills                                   # List installed modular skills & stack triggers
agyis rules --lint                             # Lint workspace skills and rules for echoes
agyis agents                                   # List 9 built-in role-pinned playbooks (0 custom .md agents)
agyis agents prompt <role>                     # Print [AGYIS-ROLE: <role>] Turn-0 prompt for built-in self/research
agyis subagents --liveness                     # Inspect active subagents & heartbeat liveness
agyis cockpit status                           # Print flight deck status, runway tokens & git state
agyis cockpit route <workflow>                 # Display dynamic subagent router briefing & payload
agyis checkpoint status                        # Check pre-compaction state capture & horizon status
agyis summarize --checkpoint latest            # Summarize checkpoint & ranged trajectory steps
agyis crosstalk status                         # Check inbound crosstalk baton, active hops & surface
agyis crosstalk list                           # List Desktop & CLI peer conversations across projects

# ◆ Remote Operations & Empirical Telemetry
agyis remote exec <target> "<cmd>"             # Multiplexed SSH with login-shell promotion
agyis remote script <target> <file>            # Stdin script streaming (zero disk footprint)
agyis remote triage <target>                   # Compact (<2KB) multi-component health report
agyis sync                                     # Bi-directional telemetry synchronization
```

<!-- End AGYIS-HARNESS -->
