# DSH 独立写入保护示例

**默认不加载，与当前依赖 Worker Shell 回报的 Orca 自动模式互斥。** 此示例会拒绝 Shell，因而 DSH 无法调用 `orca orchestration ask`、`send` 或报告 `worker_done`。请仅在独立、本地、原生工具模式的 DSH ACP 实例中使用。Orca Supervisor 不会替你安装它或修改现有配置。

## 按实例启用

1. 在工作区外的可信目录中放置 `guard.mjs` 和下列 `guard.patch.yml`。修改路径为实际值。示例只允许向已有的 `lib/login` 和 `test/login` 目录及其子目录写入。`writable: []` 禁止全部受管写入。

   ```yaml
   - insert:
       - id: orca-supervisor-write-guard
         name: './guard.mjs'
         config:
           workspace: 'E:/projects/demo'
           writable:
             - 'lib/login'
             - 'test/login'
   ```

2. 让独立 ACP 客户端以 `dsh --profile acp --patch E:/guards/guard.patch.yml` 启动该实例，启动路径按实际文件位置调整。DSH 按[补丁文件的目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/boot/app-boot/src/index.ts#L507-L522)解析 `./guard.mjs`。使用配置中的真实工作区绝对路径作为会话初始目录。停止该实例并移除启动参数即可停用。
3. 先在临时项目中确认扩展已加载。检查允许目录内的普通文件可写，越界、链接写入及 Shell 操作被拒绝，并在磁盘上独立核对。任何一项没有确认时，按未保护处理。回合正常结束无法证明拦截有效。

## 适用边界

- 以会话初始目录匹配显式配置的工作区及子目录。其他工作区、无会话调用及从其他路径别名启动的会话不在保护范围。不要让不受管的实例同时操作这些文件。
- 放行 `read`、`read_image`、`glob`、`grep`，读取权限仍由 DSH 管理。仅允许原生 `write`、`edit` 使用普通相对路径，不接受 `.`、`..`、绝对路径、权限升级或变更后的当前目录。拒绝 `apply_patch`、Shell、MCP、`run_code`、子代理和其他未列入白名单的工具。需信任已加载的工具实现。
- 仅针对本机文件系统。路径检查和实际写入分开执行，不能阻止并发替换路径、外部进程或其他插件直接写盘。请保留 DSH 自身权限和操作系统隔离措施。

接口依据为 DSH `dsh-v0.2.2-rc.1` 的 [配置叠加](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/cli/src/profile-boot.ts#L212-L235)、[工具守卫](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/tools/src/index.ts#L379-L400)和[工作目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/session/working-directory/src/index.ts#L109-L136)。示例尚未做运行验证。
