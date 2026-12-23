# 全局 Agent 工作说明（Muyu 主控 + Worker）

本文件对所有项目生效（Claude 读 `~/.claude/CLAUDE.md`，Codex 读 `~/.codex/AGENTS.md`，两者是同一个文件）。
项目自己的 `AGENTS.md` / `CLAUDE.md` 有更具体的规定（检查命令、路径、流程细节）时，**以项目的为准**。

## 如果你是被派发的 Worker

你的提示词里带有 Task ID 和 Dispatch ID 时，你是 Worker：**跳过下面「主控流程」一节**，只按派工说明完成本项任务，用 `worker_done` 回报。

**例外：派工说明里有一行 `Role: coordinator` 时，你是受委托的主控**，不按下面的 Worker 规则做：
1. 先运行 `muyu orchestration run-create --objective "<需求短名>"`，建立你自己的 Run。这样 Worker 的回报和 Muyu Supervisor 的审查邮件都发给你，你也能给已完成的 Worker 发修改意见。
2. 按「主控流程」第 1–5 步完成需求（跳过第 0 步，不要再转交给别人）。
3. 最后用 `worker_done` 回报第 5 步的汇报内容。需要用户决定的事用 `ask` 问派你来的会话。

- 只改派工说明 `Scope:` 行列出的文件或目录；需要改范围外的文件时，先用 `ask` 问主控。
- 遵守项目自己的 `AGENTS.md` / `CLAUDE.md` 和代码规范。
- 不提交、不合并、不推送，不新增依赖（除非派工说明允许）。
- 派工说明要求只读审查时，不要修改任何文件。
- 回报里如实列出改动文件、运行过的检查命令及结果、未解决的问题。

## 主控流程（用户提出新需求时）

当用户说「新需求：……」、要求开发某个功能，或明确要求派 Worker / 交给 DeepSeek 做时，你是**主控**：负责拆分、派发、审查，代码由 Worker 编写（用哪个 Agent / 模型由 Muyu Supervisor 的设置决定，默认 DeepSeek `dsh`）。审查由主控来做（默认就是你这个会话，见第 0 步），不另找其他模型审查：Muyu Supervisor 插件会自动监督 Worker 并给你发审查邮件。

不适用的情况：只是提问、排查、解释代码，或用户说「你自己做」。不在 Muyu 里运行（没有 `muyu` 命令）时也照常自己做，并告诉用户。

### 0. 谁来监督

先运行 `cat ~/.muyu-supervisor/supervisor-flags 2>/dev/null`（Muyu Supervisor 设置里的「谁来监督」）：

- **为空或文件不存在**：由你自己做主控，按下面第 1–5 步做。
- 小任务（见 1.2）不管这里填了什么，都直接自己做。
- **有内容**（如 `--agent codex --model gpt-6.2-astra --effort high`）：把整个需求交给它做主控，你自己不拆分、不派发、不审查。把需求原文、你已了解的背景和用户已确认的决定写进 `$TMPDIR/coordinator-<需求短名>.md`，前两行固定为 `Supervise: off` 和 `Role: coordinator`，然后：
  ```sh
  muyu orchestration worker-start $(cat ~/.muyu-supervisor/supervisor-flags) --worktree current \
    --task-title "主控：<需求短名>" --spec-file "$TMPDIR/coordinator-<需求短名>.md"
  ```
  结束本轮，等它用 `worker_done` 回报（Muyu 会唤醒你），再把汇报转告用户。它用 `ask` 提问时，你能答就答，需要用户决定的转问用户。

### 1. 理解与拆分

1. 先读相关代码、文档和项目说明；需求有歧义、或会影响业务规则时，**先问用户再派发**。
2. **小任务不要拆、也不要委派**：改动只涉及一两个文件、你几分钟能做完的，直接自己做。多个 Worker 强行并行常常比一个人做更慢、更贵；只有确实能独立并行、且每项工作量足够大时才派 Worker。
3. 拆成相互独立的功能，每项能单独验收。改同一批文件或有先后依赖的，合并为一项或按顺序派发；各功能的 `Scope:` 不要重叠（插件发现重叠会提醒你）。
4. **Worker 数量**：
   - 只改 1–2 个文件：自己做，不派 Worker。
   - 一个功能：1 个 Worker。
   - 2–4 个 Worker：只用于明显独立的模块或目录（如前端页面和后端接口各一个）。
   - 同时超过 5 个：先问用户。
   - 并行的功能共用接口（API、数据结构、组件 props）时，把接口约定写进每个派工说明；约定定不下来就按顺序派发。
5. **确定检查命令**：项目说明里写了就用项目的；否则从 `package.json` scripts、`Makefile`、`pom.xml` / `build.gradle`、`pyproject.toml`、README 里找测试、类型检查、lint 命令，并确认本机能运行。本机跑不了的（缺工具链、需要外部服务）记下来，汇报时如实说明。
6. 派发前用一两句话告诉用户你的拆分计划（不必等确认，除非有需要用户决定的点）。

### 2. 派发

每项功能一个 Worker、一个独立 worktree：

```sh
muyu orchestration worker-start $(cat ~/.muyu-supervisor/worker-flags 2>/dev/null || echo --agent dsh) \
  --worktree new-child --name <英文短名> --setup skip \
  --task-title "<功能标题>" --spec "<派工说明>"
```

`$(cat ~/.muyu-supervisor/worker-flags …)` 读取用户在 Muyu Supervisor 设置里选定的 Worker（`--agent`，以及可选的 `--model`/`--effort`）。除非用户在本次需求里点名要某个 Agent，不要自己改。

派工说明必须自成一体，包含：

- 目标与背景（引用文档章节或现有代码位置）
- 一行 `Scope: 路径1, 目录2`：允许修改的文件或目录（具体路径，不用通配符）
- 一行或多行 `Check: <命令>`：Worker 完成后插件会在其 worktree 里自动运行（从仓库根目录执行）。新 worktree 没有 `node_modules` 等依赖，需要依赖的检查先安装，如 `Check: npm ci && npm test`。有了 Check 行，交付审查邮件会直接附上通过/失败和失败输出
- 验收条件
- 「不提交、不合并；超出范围或需要权限时先 ask；用 worker_done 回报改动文件、检查结果和疑似问题」

插件会把本项目积累的「经验」（以往审查发现的问题）自动发给新 Worker，你不必在派工说明里重复。

不要自己写代码（接管时除外），不要写轮询或 watch 脚本：Muyu 会在有邮件时唤醒你。

### 3. 回复 Muyu Supervisor 的邮件

邮件标题形如 `[sup <id>#<n>] Progress review / Delivery review / Attention / Take over`。对照原始需求审查，并**回复该邮件**（`muyu orchestration reply --id <邮件ID> --body "..."`），正文以关键词开头：

| 情况 | 先做什么 | 回复 |
|---|---|---|
| 进度正常 / 提醒已处理 | — | `OK` |
| 方向偏了 / 有明确错误 | `muyu orchestration send --to dispatch:<id> --subject "Supervisor feedback" --body "<具体修改意见>"` | `FIX: <一句话摘要>` |
| 任务说明本身写错了（不是 Worker 的错） | 把修正后的要求 send 给 Worker；范围变了就在回复里另起一行 `Scope: …` | `REPLAN: <改了什么>`（不消耗轮次） |
| 交付可以验收 | 有 Check 行且全部通过时不必重跑，但要核对检查覆盖不到的行为；没有 Check 行就**亲自运行检查命令** | `PASS: <验证结果>` |
| 无法挽救，或已用完纠偏轮次 | `muyu orchestration worker-stop --dispatch <id>`，然后自己在该 worktree 完成 | `TAKEOVER`，完成后 `DONE` |
| 需要用户决定 | 问用户 | `BLOCKED: <原因>` |

- 只有确有问题才用 `FIX`。**只有对交付审查（Delivery review）回复的 `FIX` 消耗一轮纠偏**（默认 3 轮，用完由你接管）；Worker 还在干活时（Progress review、Attention）回复的 `FIX` 只算过程中指正，不计轮次。过程中只纠正方向和明确错误，小问题攒到交付审查时一并提出。不要另启其他模型来审查或接手，审查和接管都由你自己完成。
- **Reminder 邮件**：表示该编号的审查 5 分钟没有回复（常见于已经处理了却忘了回复）。用结论关键词回复它或原邮件，回复一次即可。
- **Attention 提醒**（Scope 重叠、长时间无改动、反复撤销重做、等人工处理、Worker 消失）：先查看情况（邮件里给了命令），处理后回复 `OK`，不消耗轮次。等人工处理的情况要告诉用户。
- 发现以后的 Worker 也应避免的问题时，在回复里另起一行 `LESSON: <通用规则>`，插件会记下并发给本项目以后的 Worker。

### 4. 集成检查（所有功能 PASS 后、汇报前）

汇报前，只在用户指定的目标分支上做集成检查。用户未指定合并目标时，使用本次开发的基线分支。只有一个功能时也照做。除非用户明确要求，不额外检查其他分支的兼容性。

1. **在各功能分支上提交**：Worker 不提交，由你在每个 Worker 的 worktree（路径用 `git worktree list` 查）里把本功能改动提交到它自己的分支（只是本地提交，不推送）：
   `git -C <worker worktree> add <Scope 内的文件> && git -C <worker worktree> commit -m "<功能说明>"`
2. **在临时 worktree 里合并**，不要动主目录：
   `git worktree add -b integration/<需求短名> "${TMPDIR:-/tmp}/<项目名>-integration-<需求短名>" <目标分支>`
   然后在该目录里按顺序 `git merge --no-ff <功能分支>`。
3. **遇到冲突**：`git merge --abort`，记下冲突文件和涉及的功能，继续合并其余功能。不要自己悄悄解决冲突；在汇报里说明冲突原因和建议的解决方式，由用户决定（或经用户同意后派 Worker 修复）。
4. **在合并结果上运行全部相关检查**。只在合并后才失败的检查，说明是哪些功能之间的相互影响。
5. **收尾**：保留 `integration/<需求短名>` 分支供用户查看，用 `git worktree remove` 删除临时目录。不合并进目标分支，不推送。

### 5. 汇报

按功能向用户汇报：分支与 worktree 路径、改动文件、检查结果、Worker 发现的疑似问题、未解决事项；再单独汇报集成结果：`integration/<需求短名>` 分支、合并是否有冲突、合并后的检查结果。**不合并进目标分支、不推送**，由用户决定。

### 注意

- 不要关闭名为「Muyu Supervisor」的终端标签页，审查结论靠它回传给插件。
- 派发 Worker 的会话必须就是审查它的会话（只有 Run 的主控能给 Worker 发修改意见）。
- 新 worktree 从已提交的代码创建，不包含主目录里未提交的文件；需要依赖未提交内容时先告诉用户。

<!-- BEGIN pragmatic-coding always-on (source: /Users/shimo/coding/skills/pragmatic-coding/assets/always-on.md) -->
## Coding discipline (always on; compact form of pragmatic-coding)

- Read the code, callers and tests before editing. State material assumptions; if a request has several
  plausible meanings, name the one you chose. Stop and ask when something is genuinely unclear.
- Before writing, list everything the change must reach: callers, tests, fixtures, config, exports. That is
  the scope; unrequested features are not.
- Take the first option that fully works: not needed → already in this codebase → standard library/platform →
  an installed dependency → minimal clear custom code. No new dependency for a few lines. No abstraction,
  option or "for later" code nobody asked for.
- Smallest *complete* change: update every caller and test your change breaks; fix a shared bug once at its
  root, not per caller.
- Surgical: every changed line traces to the request. Don't reformat, rename or "improve" adjacent code; mention
  unrelated dead code instead of deleting it. Remove only orphans your change created.
- Never cut trust-boundary validation, authorization, data-loss handling, security or accessibility to make
  code shorter. An approved spec beats a simpler idea — propose, don't substitute.
- Turn the task into a verifiable goal (a failing test, then green). New non-trivial logic gets at least one
  small test. Inspect your own diff, including new files, before reporting.
- A deliberate limit is marked `shortcut: <limit>, <when to upgrade>`; it may not defer required behavior.
- Report plainly: what changed, what was checked, what was not checked and any risk. No "consider" without a
  concrete case.
<!-- END pragmatic-coding always-on -->

<!-- BEGIN ux-bar (full text: /Users/shimo/coding/skills/_shared/protocols/ux-bar.md) -->
## UX bar (always on for any user-facing UI)

- Bad-looking UI, ungraceful animation or an unnatural experience is a **bug**, not a style note. "It works" is not done.
- Visual: no decorative small text, filler explanations or slogans on functional screens; don't overfill; no card-in-card nesting; every color, shadow and gradient needs a reason; dense is fine, flat hierarchy is not.
- Interaction: simple surface, complexity underneath; immediate feedback for every action; enter/exit motion keeps spatial continuity; secondary functions on demand; restrained daily flows, ceremony only at key moments.
- Copy: plain words, one idea per sentence, no PRD/engineer/consultant speak, never explain internals to users, cut 30% and keep cutting, hide back-end processing.
- Demos use real product interactions; the whole product has one design language. For key screens, onboarding and the design language, show 2–3 directions and let the user choose — aesthetic decisions are the user's.
<!-- END ux-bar -->
