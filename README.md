# AI Review

AI Review 是一个 GitHub App。它在 Pull Request 发生变更时审查代码，把有证据支持的问题写到对应代码行，并将关联的 CI 结果更新到同一份审查总评。审查未完成时，总评会明确标出未覆盖的范围。

[架构图](#系统架构) · [本地预览](#本地预览) · [接入 GitHub](#接入-github) · [看板指标](public/next/README.md) · [版本记录](#版本记录)

## 系统架构

![GitHub 事件进入本地持久化队列。调度器分派 PR 审查与 CI 分析，两者共享模型并发额度，核对版本后发布或更新 GitHub 总评。只读看板展示队列和用量。](docs/architecture.svg)

服务在一个 Node.js 进程内接收 Webhook、调度任务并提供看板。任务和审查进度保存在本地文件中。**同一个状态目录只应运行一个消费进程**，进程内的调度锁无法协调多个实例。

| 路径 | 如何处理 | 源码入口 |
| --- | --- | --- |
| 接收与排队 | 校验 Webhook 签名，筛选仓库和事件，先保存任务。重启后将中断的任务重新入队。 | [入口](src/index.mjs) · [队列](src/review-state.mjs) |
| PR 审查 | 按补丁组织批次，补充相关代码，先生成候选问题，再复核证据。发布前检查提交是否仍然有效。 | [上下文](src/pr-context.mjs) · [批次](src/pr-review.mjs) · [发布](src/pr-publication.mjs) |
| CI 回填 | 关联同一提交的工作流和运行轮次。常规失败会结合日志与补丁分析，受限扫描只发布允许的状态。成功重跑后更新旧提示。 | [分析](src/ci-review.mjs) · [门禁](src/ci-publication.mjs) · [回填](src/ci-backfeed.mjs) |
| 共享调度 | 交替照顾首次审查和最早到达的任务。大 PR 可在批次间让位。模型请求共享并发上限和故障退避，成功 CI 回填有独立调度位置。 | [调度](src/review-dispatcher.mjs) · [并发](src/model-concurrency.mjs) · [重试](src/retry-policy.mjs) |

### 中断后如何续审

例如一个 PR 已完成前两个批次，第三批在复核时中断。再次领取任务后，服务会核对 PR 版本、补丁、模型、审查参数及实际输入。若前两批输入相同，就可以沿用已完成的结果。第三批若已保存候选，且能恢复完整证据，就从复核继续。相关代码变化时，受影响的批次需要重新生成或复核。

超时的批次仍算未完成。若任务状态显示 `done`，请结合 PR 总评确认覆盖范围。看板分别统计首次排队、等待本地模型名额和上游请求超时，便于区分等待发生在哪一步。

## 本地预览

使用 Node.js 24 和 npm，在仓库根目录运行以下命令。测试和看板预览都可以在没有 GitHub App 私钥、模型凭据的环境中运行。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run preview:dashboard -- --port 4180
```

打开[本地看板](http://127.0.0.1:4180/)，也可以直接查看[排队高峰](http://127.0.0.1:4180/?state=busy)和[模型退避](http://127.0.0.1:4180/?state=cooldown)。预览仅监听本机回环地址，使用模拟数据。

## 接入 GitHub

1. 创建并安装 GitHub App，订阅 **Pull request** 和 **Workflow run**，将 Webhook 指向服务的 `/api/webhook`。应用需要能读取仓库内容、Actions 运行与日志，并有权限发布 PR 审查和维护进度评论。
2. 通过运行环境提供下面的配置，使用受限文件挂载私钥。选择模型服务前，确认允许向该服务发送相关代码片段和经处理的日志。
3. 使用 `npm start` 启动。检查 `GET /health` 和 `GET /ready`，并确认 `modelConfigured` 为 `true`。就绪接口展示配置状态，不会主动测试上游推理。

| 配置 | 用途 |
| --- | --- |
| `GITHUB_APP_ID`、`GITHUB_PRIVATE_KEY_PATH`、`GITHUB_WEBHOOK_SECRET` | GitHub App 身份、私钥文件路径和 Webhook 签名密钥 |
| `AI_API_KEY`、`AI_MODEL`、`AI_BASE_URL` | 模型凭据、模型名称和服务地址，建议使用 HTTPS |
| `AI_API_FORMAT` | 支持 `openai-responses`（默认）、`openai-chat`、`anthropic-messages` |
| `ALLOWED_REPOSITORIES` | 以逗号分隔的 `owner/repo` 列表。留空时处理安装范围内符合条件的仓库 |
| `AI_REVIEW_STATE_DIR` | 可写的持久化目录，默认 `./review-state`。可能包含私有审查内容 |
| `AI_REVIEW_WORKERS`、`AI_MODEL_CONCURRENCY` | 常规任务并发和模型请求并发，默认分别为 2 和 4 |
| `AI_DASHBOARD_TOKEN` | 看板数据接口的独立 Bearer 令牌。未配置时数据接口返回 503 |
| `PORT` | HTTP 端口，默认 3000 |

看板入口为 `/` 和 `/next/`，旧版保留在 `/legacy/`。平台集成可通过 `GET /api/dashboard` 读取汇总和任务进度。请将访问令牌保存在集成服务端，避免在前端代码或 URL 中暴露凭据。

## 版本记录

- [批次续审版 `127cd2d`](https://github.com/tianlinyang77/ai-review/tree/127cd2d91a97ecc64925b69541390aaf555847b5) 包含当前运行代码、调度恢复、看板和回归测试。
- [历史候选版 RC1.1](https://github.com/tianlinyang77/ai-review/tree/18feb3500e72fae22c87b420924cf4ca84178d7f) 保留了 `evidence-v1` 引擎、[回放脚本](https://github.com/tianlinyang77/ai-review/tree/18feb3500e72fae22c87b420924cf4ca84178d7f/scripts)和[验证记录](docs/RELEASE-RC1.1.txt)。该版本的引擎开关和回放命令仅适用于对应提交。

请勿提交私钥、令牌、运行日志、任务状态或部署备份。
