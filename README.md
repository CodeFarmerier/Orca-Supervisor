# Muyu Supervisor

Lets a stronger coordinator model supervise cheaper worker models in Muyu: while a worker runs, the
plugin checks its Git changes and asks the coordinator to review; it counts correction rounds and,
after three failed rounds, tells the coordinator to take the feature over.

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

## How it works

```
coordinator chat ── worker-start ──► worker (e.g. dsh / DeepSeek)
      ▲                                  │ edits files
      │                                  ▼
      │          plugin: status events + file watch → git status/diff → checks, watchdog
      └── review / attention mail ───────┘   (to run:<id>)
coordinator ── fixes (orchestration send --to dispatch:<id>) ──► worker (lands mid-task)
coordinator ── verdict reply (OK / PASS / FIX / ESCALATE / REPLAN / …) ──► plugin → rounds, lessons, metrics
```

### Task spec lines

The coordinator steers supervision with lines in the worker's task spec:

| Line | Effect |
|---|---|
| `Scope: a.js, src/b` | Files and folders the worker may change. Enables the scope, ownership and overlap checks. |
| `Check: <command>` | Run in the worktree when the worker finishes (repeatable). Pass/fail and the failing output go into the delivery review, so the coordinator does not rerun them. |
| `Review: cross` | Ask for an independent second reviewer from another model family before PASS. |
| `Supervise: off` | Do not supervise this task. |

### Reviews and alerts

1. **Discovery.** Every live orchestration worker on this machine is supervised from its first status
   event. The baseline is the worktree state at that moment, so earlier uncommitted changes are not
   blamed on the worker. Lessons recorded for the project are sent to the new worker straight away.
2. **Progress review** (worker running): sent when the changes differ from the last review, at most once
   per interval and not while a review is unanswered. A failing check is reported at once.
3. **Delivery review** (worker settled): runs the task's `Check:` commands first (outside the review
   queue), then sends the evidence: checks, the worker's own `filesModified` against Git, and the diff
   since the previous review (files cut off by the size limit follow in the next one).
4. **Attention mail** (does not use a round):
   - the task's `Scope` overlaps another live task in the same project;
   - the worker changed nothing for the stall time, keeps returning to an earlier state (a loop),
     waits on a prompt only a human can answer, or vanished without reporting;
   - the second reviewer changed files although told only to read.
5. **Ownership and overlap checks** on every review: files owned by another live task's `Scope`, or also
   changed by a parallel task in another worktree.
6. **Verdicts.** The coordinator replies to the mail; the first word is the verdict (Chinese aliases in
   brackets):

   | Reply | Meaning |
   |---|---|
   | `OK` (继续) | on track / alert handled |
   | `PASS` (通过) | delivery accepted; the feature is closed |
   | `FIX: …` (修复) | fixes sent to the worker; uses one correction round |
   | `ESCALATE: …` (升级) | handed to a stronger worker in the same worktree; uses one round |
   | `REPLAN: …` (重新规划) | the task spec was wrong and has been corrected; no round. A `Scope:` line in the reply replaces the scope. |
   | `TAKEOVER` (接管) | the coordinator finishes the feature itself; `DONE` (完成) when finished |
   | `BLOCKED: …` (受阻) | needs the user; desktop notification |

   A line `LESSON: <general rule>` (教训/经验) in any reply is stored as a lesson for the project.
7. **Rounds and escalation.** The first attempt is free. After `escalateAfterRounds` rounds the delivery
   review offers a hand-off to the stronger worker (default `codex`) with a ready-made spec file that
   carries the original task and the feedback so far; its `Escalation of: <id>` line links the new worker
   to the same feature. After the last round only TAKEOVER is offered.
8. **Second review.** For `Review: cross` tasks (or every task, per settings) the delivery review gives
   the command to start a read-only reviewer with a prepared spec (`Second review for: <id>`,
   `Supervise: off`). The plugin links it, does not supervise it, and checks it changed nothing.
9. **Lessons and metrics.** Lessons are kept per project (also detected automatically, such as workers
   under-reporting changed files) and sent to every new worker. Metrics per worker agent: finished,
   first-pass rate, correction rounds caused, escalations, takeovers, replans, report mismatches, stall
   alerts, check failures, average time.

The coordinator must send fixes and start workers itself: Muyu only lets the Run's coordinator reopen a
finished worker. A fix to a finished worker starts a follow-up dispatch on the same worker terminal; the
plugin links it to the same feature and keeps counting.

## Panel, status bar and settings

- **Supervisor panel**: features grouped into *Needs you* (BLOCKED, a worker waiting on a human, a review
  unanswered for 10 minutes), *Waiting for the coordinator* and *Working*, each with phase, rounds,
  escalations, scope, checks, `Check:` results, second-review state and history; **Review now** and
  **Stop tracking**. Then finished features, lessons (with delete) and metrics (with reset).
- **Status bar**: `Supervising N`; amber while a review waits, red when something needs you or a takeover
  runs. Pressing it shows a summary. Palette: *Show status*, *Pause or resume*.
- **Desktop notifications**: a worker waiting on a human, BLOCKED, a review unanswered for a long time, a
  takeover.
- **Settings → Muyu Supervisor**: on/off, review interval, correction rounds, agents to supervise, stall
  minutes, escalation agent/model/effort/after-rounds, second reviewer (marked / always / off) with its agent/model/effort (both default to codex · gpt-6.2-astra · high),
  check timeout, notifications.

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
