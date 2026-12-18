# 历史部署边界 · unisolated

当前工作流入口仅接受 `standard`。复现旧部署请在[固定归档](legacy-archive.md)中使用[对应版本的操作指南](https://github.com/t-shao/adf/blob/63cf432f0acc7feac19a99523e22ae8db2b9fa99/docs/engineering/unisolated-deployment.md)。

旧 Driver 允许 Owner 在无法提供 OS 隔离的宿主上，明确签署风险同意后运行授权范围内的 Agent 或 Candidate。进程拥有宿主用户权限，可能接触凭据、修改工作区外文件或访问网络，必须使用独立的低权限环境和可丢弃数据。

- `consent.json` 绑定能力范围、风险文案摘要和宿主指纹。`deployment.json` 绑定数据目录与部署，禁止混用隔离证据。
- 能力预检如实报告不可用。`initialize` 和每个 Envelope 标注 `none` 与 `isolationLimits`。禁止通过环境变量或预检失败自动切换。
- 不得作为隔离验收证据，不得与隔离基线对比。缺少所需隔离时，`pnpm test` 与 `pnpm test:candidate` 仍须失败。参见[隔离验收](linux-isolation-acceptance.md)。
- 历史 Candidate 透传保留普通退出码，信号终止映射为 `64`，仅设置失败使用 `125`。
