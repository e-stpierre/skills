# Install

This file is the source of the install block copied into `README.md` and `plugins/esp-skills/README.md`: edit the block here, then copy it verbatim into both files (`pnpm validate` checks that the copies match).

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
