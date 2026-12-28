# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Workroom Relay, in `relay/`: approve a waiting script, Claude Code prompt or Smithers run from Telegram or Slack, once, for exactly the version you read.

### Fixed
- Workflow input must be a TOML table when supplied. Wrap a scalar or array under the key your workflow expects before upgrading.
- Telegram delivery and auto-heal now record outcomes and timing without copying raw transport errors, messages or agent output into supervisor logs. Dry runs omit recipients and message previews.
- A failed supervisor log write warns on stderr and leaves console output and restart handling active. Later events retry the file.
- Supervisor logs append each entry so short messages and concurrent updates preserve prior lines and UTF-8 text.
- The supervisor, worktree status, and recovery diagnostics now read the configured heartbeat key. Hang checks allow each child a full startup timeout, respect pause state, and cannot terminate a replacement during notification.
- Log tests now preserve existing configuration and logs. Command and configuration tests clean up only their own temporary directories.
- The maintenance workflow moves on after an accepted review and retries the current task with feedback after a rejection.
- Initialization can find bundled examples when run through `bunx` and reports any fallback to the default workflow.
- New workflow templates use the supervisor's configured database, including in worktrees.
- `doctor` now reports outstanding warnings, and CLI help links to the maintained repository.
- `init --template` now passes the requested template to the main workflow generator.

## [1.0.0] - 2025-02-12

### Added
- Initial release of takopi-smithers
- CLI commands: init, start, stop, restart, status, logs, doctor
- Supervisor with health monitoring and periodic Telegram updates
- Auto-restart with exponential backoff
- File-watch reload for workflow changes
- Auto-heal system with 4 engine adapters:
  - Claude Code (default)
  - Codex (OpenAI)
  - OpenCode
  - Pi (Inflection AI)
- Git worktree support for parallel branch workflows
- Telegram topics integration via message_thread_id
- GitHub Codespaces support with devcontainer config
- Comprehensive documentation:
  - Architecture guide
  - Codespaces setup guide
  - Troubleshooting guide
  - Worktrees guide
- CI/CD pipeline with GitHub Actions
- Full test suite (unit + e2e + integration)

### Documentation
- README with quick start and configuration guide
- TAKOPI_SMITHERS.md operational rules for agents
- Auto-generated CLAUDE.md and AGENTS.md for agent context
- Complete API documentation in docs/

### Infrastructure
- Bun-based build system
- TypeScript with strict mode
- ESLint configuration
- GitHub Actions for CI and npm publishing

[Unreleased]: https://github.com/evmts/takopi-smithers/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/evmts/takopi-smithers/releases/tag/v1.0.0
