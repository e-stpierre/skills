<!-- markdownlint-disable MD033 MD041 -->
<p align="center">
  <img src="banner.png" alt="ESP Skills" width="600">
</p>

<h1 align="center">ESP Skills</h1>

<p align="center">
  <a href="https://github.com/e-stpierre/skills/releases"><img src="https://img.shields.io/github/v/release/e-stpierre/skills?include_prereleases" alt="GitHub release"></a>
  <a href="https://github.com/e-stpierre/skills/blob/main/LICENSE"><img src="https://img.shields.io/github/license/e-stpierre/skills" alt="License"></a>
</p>

<p align="center">
  <strong>A collection of human-in-the-loop interactive prompts for AI coding agents, enabling structured, repeatable workflows across diverse tasks and domains</strong>
</p>

## Getting Started

### Prerequisites

- An AI coding agent that supports plugins: Claude Code or Codex
- Basic familiarity with your agent's CLI

### Installation

<!-- esp-install:start -->

**Claude Code**: add the marketplace and install the plugin from a session:

```bash
/plugin marketplace add e-stpierre/skills
/plugin install esp-skills@esp
```

To pick up a new version, refresh the marketplace, then update the plugin:

```bash
/plugin marketplace update esp
/plugin update esp-skills@esp
```

**Codex**: add the marketplace and install the plugin from a terminal, then check that it is installed:

```bash
codex plugin marketplace add e-stpierre/skills
codex plugin add esp-skills@esp
codex plugin list --marketplace esp --json
```

To pick up a new version, refresh the marketplace snapshot, then add the plugin again:

```bash
codex plugin marketplace upgrade esp
codex plugin add esp-skills@esp
```

**Pick one install route per harness**: install esp-skills in each harness from this marketplace only. A second route (a copy of the skills, another skill installer) loads duplicate skills that shadow each other and update separately.

**Pin a release**: add the marketplace at a release tag to stay on that version (replace `v0.12.5` with any release tag):

```bash
# Claude Code
/plugin marketplace add e-stpierre/skills#v0.12.5

# Codex: either form
codex plugin marketplace add e-stpierre/skills@v0.12.5
codex plugin marketplace add e-stpierre/skills --ref v0.12.5
```

**Invoke a skill**:

| Harness     | Syntax                                                                                         | Example                  |
| ----------- | ---------------------------------------------------------------------------------------------- | ------------------------ |
| Claude Code | `/esp-skills:<skill>`, or `/<skill>` when no other installed plugin has a skill with that name | `/esp-skills:esp-commit` |
| Codex       | `$<skill>`, or pick it from `/skills`                                                          | `$esp-commit`            |

**Verified**: Codex remote install on 2026-11-26; version resolution from `plugin.json` with Claude Code 2.1.332 and Codex CLI 0.167.0 on 2026-11-28.

<!-- esp-install:end -->

## Usage

All skills ship in a single plugin and are invoked as `/esp-skills:<skill>` in Claude Code and as `$<skill>` in Codex (`$esp-commit`). See the [ESP Skills README](plugins/esp-skills/README.md) for every skill and its arguments.

```bash
# Create a branch, commit, and open a pull request
/esp-skills:esp-branch --slug add-oauth --type feature --issue 123
/esp-skills:esp-commit
/esp-skills:esp-pr

# Plan a feature with milestones and implementation steps
/esp-skills:esp-plan --type feature Add OAuth login

# Review a pull request for high-signal issues
/esp-skills:esp-review --target "PR 123"

# Run a plan as a ralph loop: one fresh agent and one commit per milestone
/esp-skills:esp-ralph path/to/plan.md

# Delegate a read-only task to Codex
/esp-skills:esp-codex Explain how the config layers are merged
```

See [Cost and Tokens](docs/cost-and-tokens.md) for where the tokens of a long run go.

## Contributing

Found a bug or have a suggestion? Please [open an issue](https://github.com/e-stpierre/skills/issues) on GitHub.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
