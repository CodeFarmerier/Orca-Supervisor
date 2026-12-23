# Muyu Supervisor

Lets the chat you are talking to (the coordinator) supervise the cheaper workers it starts in Muyu:
while a worker runs, the plugin checks its Git changes and asks that chat to review; it counts
correction rounds and, after three failed rounds, tells the chat to take the feature over itself.
Which agent and model do the work is a setting.

It builds on Muyu's own orchestration (`muyu orchestration worker-start`, mail, `worker_done`). It does
not call any model itself: all reviewing is done by the coordinator chat, all coding by workers.

This is the Muyu version of Orca-Supervisor. The Git evidence checks come from the Orca version, which
is kept on the [`orca` branch](https://github.com/CodeFarmerier/Orca-Supervisor/tree/orca); the
coordinator protocol is rewritten for Muyu, which has no `agent send/read` CLI.

## Install

```sh
muyu plugin install CodeFarmerier/Orca-Supervisor@main
```

Install with `@main` so Muyu follows the branch: after a push to `main`,
`muyu plugin update codefarmerier.muyu-supervisor` installs the new commit. Without a branch or tag
Muyu pins the install to one commit and `update` reports it as pinned; to switch an existing install,
uninstall it and install again with `@main` (reinstalling the same content keeps the pin).

Muyu prints the permissions it would grant (agent status, workspaces, plugin storage and settings,
notifications) and the command to re-run with `--approve <fingerprint>`.

### Coordinator instructions

The plugin only reviews; the coordinator chat follows written instructions for splitting work, dispatching
workers and replying to review mail. [`docs/AGENTS.md`](docs/AGENTS.md) is the set used with this plugin
(in Chinese). Put it where your agents read global instructions, for example `~/.codex/AGENTS.md` for
Codex, with `~/.claude/CLAUDE.md` linked to the same file for Claude. A project's own `AGENTS.md` /
`CLAUDE.md` takes precedence where it is more specific.

## How it works

```
coordinator chat ── worker-start ──► worker (e.g. dsh / DeepSeek)
      ▲                                  │ edits files
      │                                  ▼
      │          plugin: status events + file watch → git status/diff → checks, watchdog
      └── review / attention mail ───────┘   (to run:<id>)
coordinator ── fixes (orchestration send --to dispatch:<id>) ──► worker (lands mid-task)
coordinator ── verdict reply (OK / PASS / FIX / REPLAN / TAKEOVER / …) ──► plugin → rounds, lessons, metrics
```

### Task spec lines

The coordinator steers supervision with lines in the worker's task spec:

| Line | Effect |
|---|---|
| `Scope: a.js, src/b` | Files and folders the worker may change. Enables the scope, ownership and overlap checks. |
| `Check: <command>` | Run in the worktree when the worker finishes (repeatable). Pass/fail and the failing output go into the delivery review, so the coordinator does not rerun them. |
| `Supervise: off` | Do not supervise this task, nor follow-ups sent to the same worker. |
| `Role: coordinator` | Read by the instructions, not the plugin: this worker is a delegated coordinator. |

### Reviews and alerts

1. **Discovery.** Every live orchestration worker on this machine is supervised from its first status
   event. The baseline is the worktree state at that moment, so earlier uncommitted changes are not
   blamed on the worker. Lessons recorded for the project are sent to the new worker straight away.
2. **Progress review** (worker running): one direction check, a few minutes after the worker starts
   (setting *Minutes before the direction check*, default 3) and once it has changed files; again after a
   REPLAN. After that the worker is left alone until delivery, except that a newly failing check (scope,
   HEAD, conflicts) is reported at once. *Review now* in the panel sends one any time.
3. **Delivery review** (worker settled): runs the task's `Check:` commands first (outside the review
   queue), then sends the evidence: checks, the worker's own `filesModified` against Git, and the diff
   since the previous review (files cut off by the size limit follow in the next one).
4. **Attention mail** (does not use a round):
   - the task's `Scope` overlaps another live task in the same project;
   - the worker changed nothing for the stall time, keeps returning to an earlier state (a loop),
     waits on a prompt only a human can answer, or vanished without reporting.
   - every 5th mid-work FIX: the worker may not be converging, so the coordinator is asked to consider a
     REPLAN with clearer requirements or a TAKEOVER (nothing is done automatically).
5. **Ownership and overlap checks** on every review: files owned by another live task's `Scope`, or also
   changed by a parallel task in another worktree.
6. **Verdicts.** The coordinator replies to the mail; the first word is the verdict (Chinese aliases in
   brackets):

   | Reply | Meaning |
   |---|---|
   | `OK` (继续) | on track / alert handled |
   | `PASS` (通过) | delivery accepted; the feature is closed |
   | `FIX: …` (修复) | fixes sent to the worker. After a delivery review it uses one correction round; while the worker is still running it only steers it (counted separately, no round) |
   | `REPLAN: …` (重新规划) | the task spec was wrong and has been corrected; no round. A `Scope:` line in the reply replaces the scope. |
   | `TAKEOVER` (接管) | the coordinator finishes the feature itself; `DONE` (完成) when finished |
   | `BLOCKED: …` (受阻) | needs the user; desktop notification |

   A line `LESSON: <general rule>` (教训/经验) in any reply is stored as a lesson for the project.
7. **Rounds and takeover.** A round is a rejected delivery: only a FIX in reply to a delivery review
   uses one. FIX in reply to a progress review or an attention mail steers the running worker and
   uses no round (the panel shows it as "Steered n×"). After the last round only TAKEOVER is offered:
   the coordinator stops the worker and finishes the feature itself.
8. **Lessons and metrics.** Lessons are kept per project (also detected automatically, such as workers
   under-reporting changed files) and sent to every new worker. Metrics per worker agent: finished,
   first-pass rate, correction rounds caused, mid-work corrections, takeovers, replans, report mismatches, stall
   alerts, check failures, average time.

The coordinator must send fixes and start workers itself: Muyu only lets the Run's coordinator reopen a
finished worker. A fix to a finished worker starts a follow-up dispatch on the same worker terminal; the
plugin links it to the same feature and keeps counting.

## Panel, status bar and settings

- **Supervisor panel**: features grouped into *Needs you* (BLOCKED, a worker waiting on a human, a review
  unanswered for 10 minutes), *Waiting for the coordinator* and *Working*, each with phase, rounds,
  scope, checks, `Check:` results and history; **Review now** and
  **Stop tracking**. Then finished features, lessons (with delete) and metrics (with reset).
- **Status bar**: `Supervising N`; amber while a review waits, red when something needs you or a takeover
  runs. Pressing it shows a summary. Palette: *Show status*, *Pause or resume*.
- **Unanswered reviews**: after 5 minutes the coordinator gets one reminder (with the same `[sup id#n]` tag,
  so a reply to either counts); after 10 minutes the feature moves to *Needs you* and you are notified.
  A takeover is not reminded.
- **Desktop notifications**: a worker waiting on a human, BLOCKED, a review unanswered for 10 minutes, a
  takeover.
- **Settings → Muyu Supervisor**: on/off, who does the work, who supervises, direction-check delay, correction
  rounds, stall minutes, check timeout, notifications.

## Choosing a model

**Who does the work** and **Who supervises** each take a model, optionally followed by a reasoning
effort: `gpt-6.2-astra high`, `claude-sonnet-5-5`, `opus max`. The agent follows from the model: the
plugin looks it up in Muyu's model catalog (`agent-model-catalog.db`, the models each agent has
discovered) and, for models the catalog has not seen, by name (`gpt-*` → Codex, `claude-*`/opus/sonnet →
Claude, `deepseek*` → dsh). An agent id on its own (`dsh`, `codex`, `cursor`) starts that agent with its
default model. The panel's settings section offers the catalog as a model dropdown, plus an effort
dropdown for models that have efforts.

Muyu picks a model at launch only for Claude, Codex, Cursor, Antigravity, Grok, Muse, OMP and Pi. Other
agents, dsh included, run the model from their own config, so any DeepSeek model simply means dsh. A
setting that names nothing Muyu can start falls back to its default (dsh / this chat), and the panel
says so.

## Choosing the worker

The plugin does not start workers; the coordinator does. So that the setting decides who does the work,
the plugin writes the resolved flags to `~/.muyu-supervisor/worker-flags` whenever settings load or
change, for example `--agent dsh` (the default) or `--agent codex --model gpt-6.2-astra --effort high`.
The coordinator's instructions dispatch with:

```sh
muyu orchestration worker-start $(cat ~/.muyu-supervisor/worker-flags 2>/dev/null || echo --agent dsh) \
  --worktree new-child --name <name> --setup skip --task-title "<title>" --spec "<spec>"
```

Models may only contain letters, digits and `. _ : @ / + -` (the file is read unquoted by a shell);
catalog models with other characters, such as `claude-fable-5-2[1m]`, are not offered.

## Choosing who supervises

Left empty (the default), the chat you give the requirement to is the coordinator: it splits the work,
starts the workers and answers the plugin's reviews. Set **Who supervises** to a model (for example
`gpt-6.2-astra high`) and the plugin writes its flags to
`~/.muyu-supervisor/supervisor-flags`; the chat then hands the whole requirement to a coordinator worker
of that agent and only relays its final report:

```sh
muyu orchestration worker-start $(cat ~/.muyu-supervisor/supervisor-flags) --worktree current \
  --task-title "Coordinator: <name>" --spec-file <file starting with "Supervise: off" and "Role: coordinator">
```

The coordinator worker first runs `muyu orchestration run-create`, so it owns a Run of its own: its
workers report to it, the plugin's review mail (sent to `run:<id>`) reaches it, and it may reopen its
finished workers with fixes. It is not supervised itself (`Supervise: off`; follow-ups sent to it stay
unsupervised too).

## Language

The panel, status bar, palette command replies and notifications follow Muyu's interface language
(Simplified Chinese or English). Panels can read Muyu's locale; the background worker cannot, so the
panel passes it on each time it opens and the worker remembers it (before that, the system language
is used). Checks and history are stored as message keys, so earlier entries switch language too.

Muyu shows a plugin's Settings page, description, panel title and command titles exactly as written in
`orca-plugin.json`; it has no way to localize them. They are therefore bilingual (Chinese · English),
and the panel has its own **Settings** section with the same options in Muyu's language. Both come
from one source: `src/settings-meta.ts` (the settings) and `src/i18n.ts` (the texts);
`npm run sync-manifest` writes the bilingual manifest text from them.

Review mail to the coordinator stays in English; the coordinator may answer with English keywords or
Chinese ones (see the verdict table).

## The mailbox terminal

Muyu mail needs a sender identity, and a plugin has none, so the plugin opens a terminal tab titled
**Muyu Supervisor** (it runs `cat` and does nothing else) and sends as that terminal. Replies to it are
lost if it is closed; the plugin reopens it when it next needs to send, but leave it open while
features are under review.

## Develop

```sh
npm install                 # type declarations and tsx
npm run sync-manifest       # after changing settings-meta.ts or setting texts in i18n.ts
npm run typecheck
muyu plugin validate .
muyu plugin dev load .      # first load needs --approve <fingerprint>; unload the installed
                            # plugin first, or workers are supervised twice
muyu plugin dev request . supervisor.state   # what the supervisor is tracking
muyu plugin logs local.muyu-supervisor
```

`muyu plugin check .` renders the panel against the scenarios in `src/panel.check.ts`.
Internal timings (tick, inbox poll, unanswered-review timeout) are in `config` in `src/supervisor.ts`.
