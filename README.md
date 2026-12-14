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
muyu plugin install CodeFarmerier/Orca-Supervisor
```

Muyu prints the permissions it would grant (agent status, workspaces, plugin storage and settings,
notifications) and the command to re-run with `--approve <fingerprint>`.

## How it works

```
coordinator chat ── worker-start ──► worker (e.g. dsh / DeepSeek)
      ▲                                  │ edits files
      │                                  ▼
      │          plugin: status events + file watch → git status/diff → checks
      └── review mail (to run:<id>) ─────┘   at most once a minute, at once if a check fails
coordinator ── fixes (orchestration send --to dispatch:<id>) ──► worker (lands mid-task)
coordinator ── verdict reply (OK / PASS / FIX / TAKEOVER) ──► plugin mailbox → round counting
```

1. **Discovery.** Every live orchestration worker on this machine is supervised from its first status
   event. The baseline is the worktree state at that moment, so earlier uncommitted changes are not
   blamed on the worker.
2. **Scope.** Put a line `Scope: path/a, dir/b` in the task spec to enable the scope check. Without it
   every path is in scope.
3. **Progress review** (worker still running): sent when the changes differ from the last report, no
   more than once per minute and not while the previous review is unanswered (10 min timeout).
   A failing check (scope, HEAD moved, conflicts, whitespace) is reported immediately.
4. **Delivery review** (worker settled): the full evidence, to be compared with the worker's own
   `worker_done` report.
5. **Verdicts.** The coordinator replies to the review mail with one keyword:

   | Reply | Meaning |
   |---|---|
   | `OK` | progress is on track |
   | `PASS` | delivery accepted; the feature is closed |
   | `FIX: <summary>` | the coordinator has sent fixes to the worker; uses one correction round |
   | `TAKEOVER` | the coordinator finishes the feature itself |
   | `DONE` | takeover finished |
   | `BLOCKED: <reason>` | needs the user; shows a desktop notification |

6. **Rounds.** The first attempt is free. Each `FIX` uses a round; a `FIX` after the last round is turned
   into a takeover notice instead (stop the worker, finish in the worktree).
7. **Worker report check.** On delivery the worker's own `filesModified` is compared with what Git
   shows changed during that dispatch; differences are flagged.
8. **Incremental diffs.** The first review shows the diff against HEAD; later ones show only what
   changed since the previous review (from copies kept in the system temp folder).

The coordinator must send fixes itself: Muyu only lets the Run's coordinator reopen a finished worker.
A fix to a finished worker starts a follow-up dispatch on the same worker terminal; the plugin links it
to the same feature and keeps counting.

## Panel, status bar and settings

- **Supervisor panel** (right sidebar, activity icon): an on/off switch; a card per feature under
  supervision with its phase, correction rounds, scope, changed files, latest checks, the review
  waiting for a verdict and its history; **Review now** (send a progress review immediately) and
  **Stop tracking**; finished features underneath.
- **Status bar**: `Supervising N`, amber while a review waits for the coordinator, red during a
  takeover. Pressing it shows a summary. Palette: *Muyu Supervisor: Show status*, *Pause or resume*.
- **Settings → Muyu Supervisor**: on/off, minimum seconds between progress reviews (default 60),
  correction rounds before takeover (default 3), and which agents to supervise (empty = all, e.g.
  `dsh`). A task opts out with a line `Supervise: off` in its spec.

## Language

The panel, status bar, palette command replies and notifications follow Muyu's interface language
(Simplified Chinese or English). Panels can read Muyu's locale; the background worker cannot, so the
panel passes it on each time it opens and the worker remembers it (before that, the system language
is used). Checks and history are stored as message keys, so earlier entries switch language too.
Review mail to the coordinator stays in English; the coordinator may answer with English keywords or
Chinese ones (继续 = OK, 通过 = PASS, 修复 = FIX, 接管 = TAKEOVER, 完成 = DONE, 受阻 = BLOCKED). The
panel tab title and the Settings page come from the manifest and stay in English.

## The mailbox terminal

Muyu mail needs a sender identity, and a plugin has none, so the plugin opens a terminal tab titled
**Muyu Supervisor** (it runs `cat` and does nothing else) and sends as that terminal. Replies to it are
lost if it is closed; the plugin reopens it when it next needs to send, but leave it open while
features are under review.

## Develop

```sh
npm install                 # type declarations only
npm run typecheck
muyu plugin validate .
muyu plugin dev load .      # first load needs --approve <fingerprint>
muyu plugin dev request . supervisor.state   # what the supervisor is tracking
muyu plugin logs local.muyu-supervisor
```

`muyu plugin check .` renders the panel against the scenarios in `src/panel.check.ts`.
Internal timings (tick, inbox poll, unanswered-review timeout) are in `config` in `src/supervisor.ts`.
