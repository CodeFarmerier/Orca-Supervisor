# Orca Supervisor · 技术设计

[使用说明](../README.md) · [离线交互演示](./panel-preview.html) · [实际插件入口](../orca-plugin.json)

插件在本机运行。面板负责绑定主控和发出任务，后台维护功能状态。主控从自己的 Chat 调用 Orca 编排命令，执行者使用已有 Agent 的登录、模型与权限。只处理从监督面板提交的需求。

## 组件和协议

| 文件 | 职责 |
|---|---|
| [worker/main.mjs](../worker/main.mjs) | 选择当前本机 Git 工作区，保存配置和任务，响应面板请求。 |
| [worker/catalog.mjs](../worker/catalog.mjs) | 按工作区读取 Orca 的 Agent、模型目录并核对所选 ID。 |
| [worker/protocol.mjs](../worker/protocol.mjs) | 规划、派工、过程抽查、验收、亲自修复的提示及输入校验。 |
| [worker/engine.mjs](../worker/engine.mjs) | 分配工作区，执行依赖队列，累计纠偏次数，处理退出、暂停与接管。 |
| [worker/orca.mjs](../worker/orca.mjs) | 通过本机 CLI 发送 Chat 请求，关联请求与回执，检查执行者身份和存活状态。 |
| [worker/evidence.mjs](../worker/evidence.mjs) | 采集 Git 基线，监听文件变化，重新计算范围、差异和格式检查结果。 |
| [panel](../panel) | 原生 HTML 面板，通过 plugin.request 请求后台，changed 事件触发数据刷新。 |

## 选择主控和执行模型

面板从 [agent installed](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/agents/installed-agents.ts) 获取当前工作区可用的 Agent，按需用 [agent models](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/agents/agent-models.ts) 获取所选 Agent 的模型。相同工作区与 Agent 的请求共享结果，刷新后清除旧目录。界面使用模型标签，后台用返回的原始 ID 校验和派工。默认模型不传 `--model`。部分 ID 包含引号或斜杠，如 [DSH 的模型标识](https://github.com/stablyai/orca/blob/v1.4.306/src/main/acp/acp-dialects/dsh-dialect.ts)，必须保留为一个完整参数。

已有主控绑定 [agent list 的会话 ID](https://github.com/stablyai/orca/blob/v1.4.306/src/shared/agent-conversations/agent-conversation-contracts.ts)。现有 Chat 的当前模型不在会话列表中。用户明确点击创建时调用 `agent launch --surface chat`，不传任务内容。仅在 Orca 返回原生 Chat 且会话 ID 与 Agent 在当前工作区匹配时预选。执行模型按功能保存，重分配要先按实际工作区校验新选择，再等待旧执行者退出。启动后用 `worker-show` 核对原始请求参数。默认方式要求不传模型参数，宿主可以按自己的配置解析出实际型号。

## 从需求到验收

1. **明确主控。** 通过 workspace.readContext 与 workspace.list 选取当前工作区。用 agent list 按路径筛出本机 Chat 候选。不按会话标题猜测目标。
2. **关联消息。** 同一主控的请求排队。agent send 返回受理回执，agent wait 只接受独立且成功的回合，再由 agent read 匹配本次随机标识与单行 JSON。只读取所选主控的近期历史，保留关联信息。若无法对上会话或请求，则显示阻塞。这个协议无需 MCP 服务，也不需要在主控里安装额外的 Skill。结构化回复依赖模型按指令执行。
3. **智能委派。** 主控声明各项功能的目标、允许文件、执行角色、前置项。把互相依赖或范围重叠的功能归入同一个工作区，按返回顺序串行。其他独立链可以同时执行，不在插件里设置 Worker 数量上限。当前工作区模式仅允许一项写入。
4. **先基线后派工。** 独立模式由插件通过 workspace.create 从所选分支创建工作区，跳过 setup，不自动复制未提交文件。后续功能沿用前置工作区，核对上一次验收的文件摘要。记录 HEAD、已变更的受跟踪和未跟踪文件指纹后才让主控通过 worker-start 派工。每次提供新的任务标识，用 worker-show 及 task-list 交叉核对标识、Agent、工作区和派工关系。
5. **持续监督。** 文件监听合并变化，周期性复查 Git。检查 HEAD 变化、越界、既有修改重叠、依赖和锁文件、合并冲突、Git 空白问题。发现新的越界写入或基线冲突时停止当前派工。适用的 AGENTS.md、相邻实现、格式和业务约束由主控结合实际文件审核。插件不消费主控的编排收件箱。
6. **独立验收。** 工作者报告成功后，等待其退出，主控核实实际代码和用户要求。只读审查请求发出前保存工作区指纹，中断重试沿用该指纹。最终检查同时生成验收摘要，指纹变化则原审查结果失效。不能用任务完成回执直接放行后继任务。见 [Orca 依赖语义](https://github.com/stablyai/orca/blob/v1.4.306/skill-guides/orchestration.md#L147-L154)。

## 按功能计数

执行者工作期间，主控空闲且文件有新变化时才请求只读抽查。同一派工两次请求至少间隔 60 秒。抽查与 Git 监听并行，意见只能触发提前复核，不能直接验收、增加纠偏次数或授予权限。主控返回意见之后重新采集文件指纹，派工已结束或指纹已变化就丢弃该意见。抽查等待超时后保留请求 ID，后续主控请求会先确认原回合是否结束。

Orca 的 [worker_done 交付记录](https://github.com/stablyai/orca/blob/v1.4.306/src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts#L265-L282) 带有来源和结果。即使停止请求与交付同时发生，插件也会在核实退出时读取最终报告。执行者明确报告未完成时，主控必须说明代码问题或实际阻塞原因。没有交付报告的启动和服务故障保留现场供用户核实。

同一功能的代码或业务问题按验收轮次归并。执行者成功启动纠偏后才占用额度。权限、启动、网络及环境故障单独报告，不作为新的代码纠偏。人工暂停、换执行者、恢复和重新关联均沿用功能记录。

| 当前交付 | 验收不通过 | 已用额度 |
|---|---|---|
| 初次开发 | 发出第 1 次纠偏 | 1 / 3 |
| 第 1 次纠偏 | 发出第 2 次纠偏 | 2 / 3 |
| 第 2 次纠偏 | 发出第 3 次纠偏 | 3 / 3 |
| 第 3 次纠偏 | 原主控亲自处理，禁止自动回派 | 3 / 3 |

每轮返工在原工作区启动独立派工，传递功能目标、范围、上次审查结论和前次派工 ID。插件只跟踪功能的三轮纠偏，Orca 自带的[启动重试与熔断规则](https://github.com/stablyai/orca/blob/v1.4.306/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L70-L105)仍由宿主管理。第三次通过即可完成，无需接管。每项新功能均从零计数。

## 交接和异常恢复

- 正在执行的派工使用 worker-stop，已提交结果的派工使用 worker-release。以 [Orca 存活判定](https://github.com/stablyai/orca/blob/v1.4.306/src/shared/orchestration/fleet/orchestration-fleet-worker-projection.ts#L46-L98) 为准。结合当前 Run 中工作区和助手的执行清单核实退出。回执丢失、状态不明、仍有写任务时不能自动交接。
- 接管由绑定的主控在原路径亲自执行。没有权限则阻塞。主控仍未通过时保留证据，不自动无限重试。这个过程不自动合并、推送、删除工作区或清空未提交成果。
- 暂停停止当前受管执行者并保留文件，恢复会启动新派工。终止正在处理的主控回合时等待该回合返回。手动结束跟踪只解除插件管理，须事先在 Orca 内核对真实写入者。
- 计划原文、请求状态和功能记录保存在插件私有存储。整批功能记录和索引均写入成功后才进入调度。首次打开面板会读取各工作区索引中的记录，恢复已有目录占用。重启后进行中的功能转为受阻，保留原暂停和阻塞状态。
- 对已经受理的请求，通过原 ID 查询回合。发送结果不明且宿主提供请求 ID 时，仅用原参数和 [`--retry-request`](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/specs/agent-conversations.ts) 重放回执。无法重放的派工需要人工关联。已结束的主控写入回合在验收失败后只读复核，继续写入需要显式接管。
- [Orca 私有存储配额](https://github.com/stablyai/orca/blob/v1.4.306/src/shared/plugins/workers/plugin-host-api-storage-schemas.ts)为单条 256 KiB、全插件 5 MiB、最多 1024 个键。每个工作区一个索引，每个功能一条记录。基线超过 128 KiB 时暂停准备，给回执和控制状态留出空间。记录只保留最近 120 条且合计不超过 24 KiB，过大的检查列表会在面板标明截断。完整差异请在本地工作区查看。历史记录也占用配额。
- 变更检测只针对 Git 可见文件。未跟踪的忽略项、工作区之外的写入、其他独立工具进程均不受此机制强制隔离。[独立 DSH 保护示例](../adapters/dsh/README.md) 禁用 Shell，不能直接叠加到依赖 Shell 回报的自动流程。

## 源码核实结果

研究基线为 [Orca v1.4.306](https://github.com/stablyai/orca/tree/67c9a64fce18593e1e1f1e6d98c9d6c72361a3e3) 和 [DSH 0.2.2-rc.1](https://github.com/deepseek-ai/deepseek-harness/tree/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db)。版本号用于定位接口。

| 核实项 | 对设计的影响 |
|---|---|
| [Orca 插件清单](https://github.com/stablyai/orca/blob/v1.4.306/docs/reference/plugin-manifest.md#L29-L52)支持后台进程、面板、状态栏与 MCP。内嵌 skills 字段仍保留待用。 | 使用原生 JavaScript 后台和侧栏。由状态栏贡献保持后台运行，不依赖面板一直打开。首版从绑定的主控会话启动流程。 |
| [插件事件](https://github.com/stablyai/orca/blob/v1.4.306/docs/reference/plugin-host-api.md#L400-L419)只覆盖特定情形。工作区事件报告焦点等变化，Agent 状态事件面向终端。 | 原生 Chat 的真实状态取自编排回执。文件变更由本地工作区监听与 Git 复核补齐。 |
| [Agent 命令](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/specs/agent-conversations.ts#L5-L78)支持列出、定位、发消息及等待。Chat 在清空上下文后可保留相同 Orca ID。[会话身份检查](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/orchestration/identity/session-caller-flags.ts#L14-L39)限制冒用主控。 | 指定主控 ID 和项目。插件可以向绑定的 Chat 发送控制请求，拥有 Run 的主控发出编排命令。仅收到消息回执时显示“已受理”。 |
| [DSH 启动参数](https://github.com/stablyai/orca/blob/v1.4.306/src/shared/agent-launch/catalog/acp-chat-command-display.ts#L8-L13)和[启动配置](https://github.com/stablyai/orca/blob/v1.4.306/src/main/dsh/dsh-acp-launch-spec.ts#L108-L149)表明 Chat 使用官方 dsh 的 acp 配置，忽略终端命令设置。[Worker 参数](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/specs/orchestration-worker-specs.ts#L43-L60)明确支持 DSH Chat。 | 主控使用原生 Chat。执行者遵循宿主配置，推荐使用官方 DSH Chat，记录中显示识别到的运行方式。 |
| [DSH 会话处理](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/acp/acp/src/session.ts#L219-L227)拒绝同一会话内重叠的 prompt。[Orca 编排指南](https://github.com/stablyai/orca/blob/v1.4.306/skill-guides/orchestration.md#L50-L59)建议分批启动约四个 Worker。 | 并发采用多个会话。指南的建议不写成插件上限，也不能保证上游任意并发。 |
| [工具 Hook 实现](https://github.com/stablyai/orca/blob/v1.4.306/src/main/agent-hooks/tool-events/agent-tool-plugin-hooks.ts#L33-L66)及[支持矩阵](https://github.com/stablyai/orca/blob/v1.4.306/src/main/agent-hooks/README.md#L93-L113)未给 DSH 提供通用的写入前否决能力。[DSH 工具管线](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/tools/src/pipeline.ts#L192-L229)支持拒绝。 | 基础模式做变更后检测。硬拦截要在 DSH 侧接入，验证覆盖路径后才在面板中标为可用。 |
| [Orca 完成和中断语义](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/specs/orchestration-send-spec.ts#L22-L28)允许完成报告中仍有失败项，中断也可能退化为排队。[DSH 上游用例](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/cli/tests/profiles/acp/tests/hooks.e2e.ts#L47-L79)显示工具被拒后回合仍可正常结束。 | 执行状态和业务验收分开。不能只看绿色状态、退出码或模型自报。 |

## 待验证的场景

| 场景 | 必须观察到的结果 |
|---|---|
| A 首轮和三次纠偏全部失败，B 同时开发 | A 按 0、1、2、3 演进，旧写入者退出前主控不能写。接管后 B 的负责人和次数不变。 |
| 第三次纠偏成功 | 直接验收，不接管。下一功能仍可分给 DSH，显示 0 / 3。 |
| 一轮发现三处问题，完成通知重复投递 | 只派一次返工。断线重连后保持原轮次。 |
| DSH 报告成功，测试失败或修改越界 | 显示未通过、具体文件和验证结果。依赖功能不得被提前放行。 |
| 启动失败、等待审批、额度不足 | 独立显示阻塞，不扣纠偏次数。 |
| 中断降级为排队，或进程仍在退出 | 面板显示待确认。禁止接管、重新分配和同范围并写。 |
| 同项目开两个 Codex，切换焦点、清空对话、重启 | 只向已核实的原主控发消息。关系不明时保持只读，不重复派工。 |
| 五项互不相干的任务和两项共用文件的任务 | 插件不因固定数量拒绝第五项，共用文件保持单写。实际吞吐单独记录。 |
| 关闭面板再打开 | 状态与宿主一致，无重复任务。无真实用量时不虚构数据。 |
| 审查等待审批时修改文件，随后恢复原回合 | 即便原回合给出通过结论，也必须重新审查变化后的内容。 |
| 重新启动后先打开正在受管的子工作区 | 该目录仍被原工作区占用，不能再次派工或发起主控写入。 |
| 主控写完后回执损坏或 Git 采集失败 | 重试只做验收，不能直接重发写入请求。 |
| 执行者在主控回复过程审查意见前修正了偏差 | 文件指纹不匹配，不因过期意见停止派工。 |
| 第三轮纠偏刚结束就报告代码未完成 | 经主控复核仍未解决，由原主控接管。新功能从零计数。 |
| 执行者提问或主控抽查等待审批 | 主控仅在原授权内回答。后台继续监控，未确认的抽查不代替验收。 |
| 切换 Agent 或工作区后，上一份模型目录才返回 | 旧结果不覆盖新选择，原有配置不被重写。 |
| 目录中含带引号的模型 ID，随后重分配给其他 Agent | 两次派工分别按原值传参，不沿用上一个 Agent 的型号。 |
| 新建主控返回终端或未能核实原生会话 | 不绑定、不发任务、不自动重复启动。 |
