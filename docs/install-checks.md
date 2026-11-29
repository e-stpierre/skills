# Install Checks

The checklist to rerun on each release, after `release.yml` has tagged it. It installs esp-skills from the marketplace in Claude Code and in Codex, from a clean profile on Windows and on Linux, and checks that the installed plugin matches the release and runs. The install commands themselves live in [install.md](install.md); this file adds the clean profile, the checks and the results to record.

## Before You Start

- The release tag exists on GitHub (`git ls-remote --tags origin v<version>`), and `plugins/esp-skills/.claude-plugin/plugin.json` on `main` holds that version
- `node` 22, `git` and `gh` (logged in) are on the `PATH`
- A scratch repository unrelated to this one, with a GitHub remote you can push to and merge into, for the `esp-ship` check. Call its path `<scratch-repo>`
- Note the CLI versions: `claude --version` and `codex --version`

## Clean Profile

Run every check from a profile with no esp-skills installed and no local marketplace, so the result reflects what a new user gets. Point each harness at an empty configuration directory for the session, and remove it afterwards. On Windows, keep the directory path short (for example under `%TEMP%`): Codex clones the marketplace inside it, and a deep path fails the checkout with `Filename too long` while `core.longpaths` is off.

Claude Code reads its configuration from `CLAUDE_CONFIG_DIR`, and asks you to log in again in the new directory:

```bash
# Linux
export CLAUDE_CONFIG_DIR="$(mktemp -d)"
claude
```

```powershell
# Windows
$env:CLAUDE_CONFIG_DIR = Join-Path $env:TEMP "esp-check-claude"
New-Item -ItemType Directory -Force $env:CLAUDE_CONFIG_DIR
claude
```

Codex reads its configuration from `CODEX_HOME`. Log in again in the new home (`codex login`), or copy `auth.json` from your usual one. On Windows, also set the sandbox mode that the first interactive run asks for, or every shell command of a skill is blocked. Use the mode Codex recommends for the device (see the Codex Windows sandbox guide); `sandbox = "unelevated"` under `[windows]` in `config.toml`, or `-c 'windows.sandbox="unelevated"'` on `codex exec`, is the fallback, and the one these checks were first run with. Record the mode with the results, since the sandbox findings below depend on it:

```bash
# Linux
export CODEX_HOME="$(mktemp -d)"
codex login
```

```powershell
# Windows
$env:CODEX_HOME = Join-Path $env:TEMP "esp-check-codex"
New-Item -ItemType Directory -Force $env:CODEX_HOME
codex login
```

## Claude Code

1. In a session started from the clean profile, add the marketplace and install the plugin:

   ```bash
   /plugin marketplace add e-stpierre/skills
   /plugin install esp-skills@esp
   ```

2. Check the version: `/plugin` (or `claude plugin list` from a terminal) lists `esp-skills` at the release version.
3. Check the inventory (see Inventory Check) against `$CLAUDE_CONFIG_DIR/plugins/cache/esp/esp-skills/<version>`. The `esp-ralph-loop` workflow is also listed as `esp-skills:esp-ralph-loop`.
4. From `<scratch-repo>`, run the skill checks (see Skill Checks) with `/esp-skills:<skill>`, in a session or with `claude -p "/esp-skills:<skill> ..."`.
5. Check the update route in a second clean profile. Removing a marketplace uninstalls its plugins, so roll the marketplace clone back instead: add the marketplace, reset its clone to the previous tag, install, then update:

   ```bash
   claude plugin marketplace add e-stpierre/skills
   git -C "$CLAUDE_CONFIG_DIR/plugins/marketplaces/esp" fetch --tags
   git -C "$CLAUDE_CONFIG_DIR/plugins/marketplaces/esp" reset --hard v<previous>
   claude plugin install esp-skills@esp
   claude plugin marketplace update esp
   claude plugin update esp-skills@esp
   ```

   Done when the install lists the previous version and `claude plugin list` then lists the release version.

## Codex

1. From the clean profile, add the marketplace, install the plugin and list it:

   ```bash
   codex plugin marketplace add e-stpierre/skills
   codex plugin add esp-skills@esp
   codex plugin list --marketplace esp --json
   ```

2. Check the version: the JSON lists `esp-skills` as installed, at the release version.
3. Check the inventory (see Inventory Check) against `$CODEX_HOME/plugins/cache/esp/esp-skills/<version>`.
4. From `<scratch-repo>`, run the skill checks (see Skill Checks) with `$<skill>`, in a `codex` session or with `codex exec '$<skill> ...' < /dev/null` (from a script, `codex exec` waits for more input on an open stdin and never starts).
5. Check the update route: in a second clean profile, add the marketplace at the previous tag (`codex plugin marketplace add e-stpierre/skills@v<previous>`) and install, then move it to the default branch and upgrade:

   ```bash
   codex plugin marketplace remove esp
   codex plugin marketplace add e-stpierre/skills
   codex plugin marketplace upgrade esp
   codex plugin add esp-skills@esp
   ```

   Done when the first install lands in `plugins/cache/esp/esp-skills/<previous>` and `codex plugin list --marketplace esp --json` then shows the release version.

## Inventory Check

The installed plugin holds exactly the skills of the `skills` array in `plugin.json`: none missing, and no skill outside it (no `in-progress/` skill). Run this from the repository root at the release tag, with the cache directory of the harness under check:

```bash
node -e '
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[1];
const want = JSON.parse(fs.readFileSync("plugins/esp-skills/.claude-plugin/plugin.json", "utf8"))
  .skills.map((s) => path.basename(s)).sort();
const have = fs.readdirSync(path.join(dir, "skills"), { recursive: true })
  .filter((f) => path.basename(f) === "SKILL.md").map((f) => path.basename(path.dirname(f))).sort();
const missing = want.filter((s) => !have.includes(s)), extra = have.filter((s) => !want.includes(s));
console.log({ missing, extra });
process.exit(missing.length || extra.length ? 1 : 0);
' "<cache-dir>"
```

Done when it prints `missing: []` and `extra: []`, and exits with 0.

## Skill Checks

Run each in a fresh session, from `<scratch-repo>`, so the skill resolves its files from the installed plugin and not from this repository:

1. **Prompt-only skill**: `esp-qna` with a question about the scratch repository (for example, "what does this repository contain?"). Done when it answers and changes no file (`git status` is clean).
2. **Script-backed skill**: `esp-config` with `show`. Done when it prints the merged configuration, which proves the skill found `scripts/config.mjs` through its relative path.
3. **Refusals**: in Codex, `esp-codex` stops with its refusal message, and `esp-ralph` stops with its refusal (it needs Claude Code). Done when neither runs a script.
4. **Shipping**, in Codex only, before marking `esp-ship` `Full` there. With the default `workspace-write` sandbox, two blockers were found on Windows with the `unelevated` mode: Codex keeps `.git` read-only even when it is listed in `writable_roots`, so creating a branch or a commit needs more access, and `node` gets `spawnSync git EPERM` when it starts `git` with captured output, which the esp-ship scripts do to read git state (`git` run directly, and `node` with inherited stdio, work). Run the check interactively first, with `workspace-write` and `--ask-for-approval on-request`, approving the commands that need more access; record which ones. `danger-full-access` is an optional workaround for a scratch repository, not a requirement. Use a scratch repository with no pull request workflows, since esp-ship also tries to fix failing checks. Start a small task (for example, "add a line to the README") with `$esp-ship --track inline --no-merge`, then interrupt the session once `ship.json` exists and the branch is created. In a new session, run `$esp-ship --resume --run-dir <run-dir>`. Done when the resumed run reuses the branch, opens one pull request, and `ship.json` records no repeated phase. Close the pull request and delete the branch afterwards.

## Record the Results

- Update the `Verified` line of the install block in [install.md](install.md) with the date, the platforms and the `claude` and `codex` versions, then copy the block into both READMEs (`pnpm validate` checks the copies)
- Name the same versions in the note below the Harness Support matrix in `plugins/esp-skills/README.md`
- When a check fails, open an issue with the platform, the harness version and the failing step, and leave the Harness Support matrix in `plugins/esp-skills/README.md` unchanged
- When the shipping check passes, update the Codex cells of `esp-ship` and `esp-orchestrate` in the Harness Support matrix (they stay `Degraded (sequential)`, since Codex runs the phases without subagents, but shipping is then verified), and drop the note below the matrix that waits for this check
- Remove the clean profile directories
