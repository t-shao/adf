# 历史部署边界 · trusted-only

当前工作流入口不接受 `trusted-only`。复现旧部署请在[固定归档](legacy-archive.md)中使用[对应版本的操作指南](https://github.com/t-shao/adf/blob/63cf432f0acc7feac19a99523e22ae8db2b9fa99/docs/engineering/trusted-only-deployment.md)。

旧 Driver 只允许经审核的确定性数据处理。Owner 通过 `trustedBundles` 与 `trustedExecution` 绑定 Bundle 和节点摘要，仅开放固定的 `/bin/cp`、`/bin/test` 操作，禁止 Agent、Candidate 和任意脚本。进程继承宿主用户权限，没有每次尝试独立的 OS 沙箱。

需要真实 Agent 或 Candidate 的场景必须按[宿主隔离要求](linux-isolation-acceptance.md)验收。独立 CLI 的 [unisolated 开发部署](unisolated-deployment.md) 有单独的同意和审计规则。
