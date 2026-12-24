# Orchestrator Setup

Get a PC and a phone ready to run `esp-orchestrate`: the orchestrator is a Claude Code session on the PC that starts and steers the child sessions, and you steer it from the PC or from the phone. This page lists every setting to turn on, how to keep the PC awake, a first run to try, and how to keep the run files in a repository.

## Overview

`esp-orchestrate` runs in Claude Code only, from a Desktop session or a session you open from the phone. It needs the `claude` CLI, `git`, `gh` signed in, and Node 22.

Read the setting tables in this order: Desktop and phone, then the compaction window, then the PC. Each row names the menu path or the settings key, and the date it was checked against the official Claude Code documentation. A row marked "not confirmed" names something this page could not verify: look for it on your own screen before relying on it.

## Desktop and Phone Settings

Checked on 2026-12-20 against the Claude Code documentation (Desktop, Remote Control, Settings and Permission modes pages) and against a test of the orchestrator on Desktop and a phone.

| Setting                        | Where                                                                                                                                      | Value                                       | Checked       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ------------- |
| Remote Control for new chats   | Desktop: Settings > Code (or Settings > Claude Code), dropdown "Use Remote Control from your phone and other devices"                      | "Continue and start new sessions"           | 2026-12-20    |
| Remote Control, by key         | `remoteControlAtStartup` in `~/.claude/settings.json`; shown in `/config` as "Enable Remote Control for all sessions"                      | `true`, if you prefer a key to the dropdown | 2026-12-20    |
| Folder offered to the phone    | Desktop: the "Folders" list in the Desktop settings (the exact menu path is not confirmed)                                                 | The repository you orchestrate, trusted     | 2026-12-20    |
| Push for a decision            | `/config` row "Push when Claude decides" (key `agentPushNotifEnabled`)                                                                     | On                                          | 2026-12-20    |
| Push for a question or prompt  | `/config` row "Push when actions required" (key `inputNeededNotifEnabled`)                                                                 | On                                          | 2026-12-20    |
| Phone app                      | The Claude app (iOS or Android), signed in to the same account and organization as Claude Code, with notifications allowed by the phone OS | Installed and signed in                     | 2026-12-20    |
| Permission mode of the session | The mode selector in the row under the prompt box, or "Permission mode" in the prompt box "+" menu; key `permissions.defaultMode`          | `auto`, or a narrower mode                  | 2026-12-20    |
| Merge rule                     | `autoMode.allow` in `~/.claude/settings.json`, once per repository (see [Merge Rule](#merge-rule))                                         | The rule that `merge-rule` prints           | 2026-12-23    |
| Trusted folder                 | Run `claude` once in the repository and accept the trust prompt (the orchestrator checks it at start; the page does not document the menu) | Accepted                                    | not confirmed |
| Auto-compact window            | `autoCompactWindow` in `~/.claude/settings.json`                                                                                           | `400000`                                    | 2026-12-20    |

### Remote Control

Remote Control connects a Desktop session to the Claude app, so the session shows in the Code tab of the phone and takes messages from it. To start a session from the phone, the folder must be in the Desktop list of folders and trusted, and the app must stay open on the PC.

Two limits of the test matter for the orchestrator:

- A session can start child sessions only on a turn you typed, from the PC or from the phone. A turn that starts by itself (a timer, a finished background command) cannot open a new Desktop session, and the app says so. The orchestrator opens its pool of workers on your typed turns, and asks you for a message when it needs more
- The child sessions do not show on the phone: you see the orchestrator and talk to it. Open a worker on the PC when you need its details

### Push Notifications

A push reaches the phone only while Remote Control is connected. Turn on the two rows of `/config` in a terminal session, once: "Push when Claude decides" and "Push when actions required". If `/config` shows "No mobile registered", open the Claude app on the phone so it refreshes its token.

No push comes while you are typing at the PC, and none comes when Remote Control is off: the question still waits in the orchestrator session. Which events the orchestrator pushes is the `orchestrate.notify` setting (default: `question`, `critical`, `finished`).

On iOS, Focus modes can hold or hide a push. On Android, battery optimization can delay it: exempt the Claude app.

### Permission Mode of the Children

A child never gets wider permissions than the orchestrator: it starts in the permission mode of the orchestrator session, or in a narrower one. Pick the mode of the orchestrator before the first message, since a mode you pick in a local session is remembered per folder and outranks the `defaultMode` of the project. Auto mode is the one the test used, and children inherited it.

If "Auto" is grayed out or missing in the selector, the Desktop documentation has an "Auto mode availability" section that says why. A child that waits on a permission prompt is answered by you in that child session, never started again with more permissions.

### Merge Rule

In auto mode, a child cannot merge a pull request that no person approved: each one waits for you, until your own settings allow it. The steps, with the CI to require on GitHub, are in [Set Up Once per Computer](../plugins/esp-skills/README.md#set-up-once-per-computer) of the plugin README.

The orchestrator warns at the start of a run when a repository has no such rule. It reads the rules that name the repository (`owner/name`) and a merge, so a rule written in other words shows a warning and still works.

Checked on 2026-12-23 (Configure auto mode and Permission modes pages): `autoMode` is read from the user settings, the managed settings and `--settings`, never from the settings of a project. The pages name no way for a plugin to supply it. They say that open sessions reload changed permissions, and say nothing about `autoMode`.

## Auto-Compact at 400k

A long run compacts its context many times. Nothing is lost, since each turn starts from the run files, but a larger window compacts less often.

- **Key**: `autoCompactWindow`, a number of tokens of `100000` or more, at most the context window of the model
- **File**: `~/.claude/settings.json`, which applies to every session you open on the PC, so the orchestrator session reads it when it starts. A skill cannot set it
- **Example**: `{ "autoCompactWindow": 400000 }`
- **Order of precedence**: the `--autocompact` flag of one session, then the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable, over this key. The `/autocompact` command saves a window for the current model under `modelSettings`, which wins over the top-level key for that model in the same file. Remove that entry if the key seems ignored
- **Checked**: 2026-12-20 (Settings reference). That a Desktop session reads the key is not confirmed by the page: the orchestrator warns at start when it finds a smaller window in the file

## Keeping the PC Awake

The orchestrator and its workers run on the PC. Remote Control reconnects after a sleep once the machine is awake and online again, but nothing runs while it sleeps, and a phone cannot start a session on a sleeping PC. The menu names below are the operating system ones, not the Claude Code documentation. Each row has the date it was checked against the support page of the system vendor, and a row marked "not confirmed" names something no page confirmed: look for it on your own screen. Menus vary by version.

| System  | Setting to change                                                                                                                                                                                               | Value                                  | Checked       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------- |
| Windows | Settings > System > Power & battery > "Screen, sleep & hibernate timeouts": "Make my device sleep after", plugged in and on battery                                                                             | Never                                  | 2026-12-20    |
| Windows | Control Panel > System and Security > Power Options > "Choose what closing the lid does" (a laptop only): "When I close the lid", in the On battery and Plugged in columns, then "Save changes"                 | Do nothing, when plugged in            | 2026-12-20    |
| Windows | "Turn my screen off after", in the same page as the sleep timeouts                                                                                                                                              | Any: a display that is off is fine     | 2026-12-20    |
| macOS   | Laptop: System Settings > Battery > Options, "Prevent automatic sleeping on power adapter when the display is off". Desktop Mac: System Settings > Energy, "Prevent automatic sleeping when the display is off" | On                                     | 2026-12-20    |
| macOS   | A closed lid sleeps a laptop, unless it is on power with an external display; or run `caffeinate -i` in a terminal for the run                                                                                  | Keep the lid open, or use `caffeinate` | not confirmed |

Keep the PC on power, and keep the network on. A display that sleeps is fine: the machine must not.

### After a Restart

A restart ends the orchestrator session and its workers. The run keeps all its state in its run directory, so nothing is lost:

1. Open Claude Desktop, and start a new session in the repository, in the same permission mode as before
2. Type `/esp-skills:esp-orchestrate --resume`. Without `--run-dir`, it continues the latest orchestrate run still `running`. Add `--run-dir <path>` to name another one
3. It takes the locks of the run and of its epic over, keeps the children still alive, and starts the others again where their files say they stopped. It tells you what it kept, restarted and lost
4. This turn is typed, so the orchestrator opens the lost workers again

### An Alert When It Stops

An orchestrator that died or waits on a permission prompt cannot tell you so itself. A scheduled task can: in Claude Desktop, create a local scheduled task that runs every hour in the repository, with the prompt `/esp-skills:esp-orchestrate --check`. It looks at every run still `running` under `runs.root`, pushes once for each one that stalled, and starts nothing: you resume it with the command it gives. A run whose session has a tool call pending for over 10 minutes counts as stalled: a prompt in the app likely holds it, and you answer it there. Run the task more often than every hour to learn of it sooner.

The task runs on the same PC, so it says nothing while the PC is off, asleep or without Claude Desktop open. It alerts at its next run after that.

## A First Run

Use a small request that fits one or two pull requests in a repository you can afford to change, with nothing urgent in it. These steps use the config defaults: `ask-important` autonomy, up to 3 children, and the `background` launcher.

### From the PC

1. In Claude Desktop, open the Code tab, and start a session in the repository. Check the model (Opus) and the permission mode (Auto) in the row under the prompt box, and that Remote Control is on in the details of the session
2. Type `/esp-skills:esp-orchestrate -l 2 "Add a contact page to the bakery site"`, with your own request. `-l 2` keeps two children at most for this first try
3. You see a start message in a few short lines: what will run, the autonomy level, the launcher, and the warnings of the preflight check. A failed check (no `gh` login, a folder that is not trusted) stops the run here with the fix
4. Each unit starts in a background session, and the orchestrator gives the commands that show it: `claude attach <id>`, `claude logs <id>` and `claude --desktop --resume <session>`. With `--launcher desktop`, worker sessions open under the orchestrator in the sidebar instead. The orchestrator then ends its turn: it does nothing until something happens
5. A question comes as plain text, numbered (`Q1`), with lettered options and the default already applied. At `ask-important`, work does not stop for it. Answer in one line, such as `Q1: b`
6. When a unit merges, the orchestrator says so in one or two lines. At the end, it prints the report with one line per unit, and a summary in the run directory

### From the Phone

1. Check the settings above, leave Desktop open on the PC, and keep the PC awake
2. In the Claude app, open the Code tab, tap the PC in the list of devices, and choose the repository folder
3. Send the same `/esp-skills:esp-orchestrate` message. The orchestrator starts its children
4. You see the same start message. The children do not show on the phone: ask the orchestrator for the status in plain words ("where are we?") and it answers from its brief
5. A push arrives for a question, a critical stop and the end of the run (the `orchestrate.notify` kinds). Answer in the same session
6. With `--launcher desktop`, send any message to add a worker or to bring lost ones back: workers open only on a turn you typed

### Settings of a Run

The options of a run are the arguments `-a|--autonomy` (`ask-all`, `ask-important`, `full-auto`), `-l|--max-parallel` (1 to 4), `-L|--launcher` (`background`, `desktop`, `auto`) and `-O|--only <range>`. Their defaults come from the `orchestrate` section of `~/.esp-skills/config.json` (`autonomy`, `max_parallel`, `launcher`, `notify`). The run folders are under `runs.root`, which defaults to `~/.esp-skills/{repo}/runs`, a directory per repository.

## Versioning the Run Files

`~/.esp-skills` holds your configuration (`config.json`) and, for each repository, its run directories (`<repo>/runs/`) and the checkouts of its units (`<repo>/worktrees/`). Runs and checkouts from earlier versions stay in `runs/` and `worktrees/` at the root. Putting it under git gives you a history of queues, decisions, plans and summaries, and a way to restore them.

Run folders may hold command output, error text and file excerpts from the repositories you work on. Keep this repository private: never push it to a public remote, and do not share it with people who cannot read your projects.

1. Create the repository and the ignore file:

   ```bash
   cd ~/.esp-skills
   git init
   ```

2. Save this as `~/.esp-skills/.gitignore`:

   ```gitignore
   # Checkouts of the units: large, and rebuilt on demand
   /worktrees/
   /*/worktrees/

   # Live locks and wait state: stale after a restart
   .locks/
   *.lock
   orchestrator-lock.json
   event-wait.json

   # Large or throwaway run files, at any depth (also in nested unit runs)
   scratch/
   captures/
   gates/
   node_modules/
   *.log
   *.diff
   *.patch
   ```

3. Check what git takes, then commit:

   ```bash
   git status --short
   git add -A
   git commit -m "Run files"
   ```

The file keeps `config.json`, and in each run folder `queue.jsonl`, `ask-orchestrator.md`, `decisions.jsonl`, `plan.md`, `summary.md`, `run.json`, `orchestrate.json`, `graph.json`, `events.jsonl`, `briefs/` and `reports/`, also for the nested unit runs under `units/`. It leaves out the worktrees, the locks, scratch folders, captures, gate output, logs and diffs. Commit now and then, for example after each run: nothing commits for you.

If a file you want gone is already tracked, `git rm --cached <path>` stops tracking it. Check `git status --short` for a large file before the first commit.

## Epics Written for the Ralph Loop

An epic can also run as a ralph loop, which is the documented fallback. Only one of the two may work an epic at a time, and the orchestrator holds an epic lock while it runs.

- **A new loop prompt** runs `orchestrate.mjs lock --epic <index>` at the start of each iteration. The command prints JSON and exits 1 while a live orchestrator session holds the epic, naming the session and the run, and exits 0 otherwise. The loop goes on only on exit 0 with `held` `false`. It ends on 1, and on any result that is not a check (another exit code, no JSON, or an installed plugin too old to know the command), with a note that says why. The check runs only between iterations, and an iteration already started goes on with its milestone: before you start the orchestrator, stop the loop, at once or when its current iteration ends
- **An older loop prompt** predates this check and never runs it, so it never ends by itself for the orchestrator. Stop that loop too before you start the orchestrator on its epic. To keep using the loop on that epic, write its prompt again with `esp-epic`, so that it checks the lock
- A lock check with no readable session list counts as held, so a broken listing stops the loop until you look at it

## Checked Sources

All checked on 2026-12-20. The first four are in the Claude Code documentation at `code.claude.com/docs/en`:

- Desktop: the Remote Control dropdown, permission modes and the Folders list
- Remote Control: starting a session from the phone, and mobile push notifications
- Settings reference: `autoCompactWindow`, `remoteControlAtStartup`, `agentPushNotifEnabled`, `inputNeededNotifEnabled` and `permissions.defaultMode`
- Permission modes: the modes and the Auto mode availability
- Configure auto mode (checked on 2026-12-23): `autoMode.allow`, `"$defaults"` and the files it is read from
- Windows sleep (support.microsoft.com, "Power settings in Windows 11"): the screen and sleep timeouts, plugged in and on battery
- Windows lid (support.microsoft.com, "Shut down, sleep, or hibernate your PC"): "Choose what closing the lid does" and "When I close the lid"
- macOS sleep (support.apple.com, Mac User Guide, "Set sleep and wake settings"): the options that prevent automatic sleeping on a laptop and on a desktop Mac. The closed lid with power and an external display, and `caffeinate`, are not confirmed by a page

The code of the plugin settles the orchestrator side: the `esp-orchestrate` skill and its `orchestrate.*` configuration keys.
