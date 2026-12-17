# AI Review 只读看板

运行 npm run preview:dashboard -- --port 4180 后，在浏览器打开 http://127.0.0.1:4180/ 。本地预览使用模拟数据，绑定回环地址。可在地址后加 ?state=busy、?state=cooldown、?state=empty、?state=error 或 ?state=unauthorized 检查高峰、退避、空闲和异常状态。

生产入口为 / 和 /next/ ，原版仍可在 /legacy/ 访问。生产接口 /api/dashboard 沿用 Bearer 令牌，预览标识仅由预览服务器添加。不要向页面输入模型 API 密钥。

## 指标

- 24 小时、7 天和 30 天是滚动时间窗，累计趋势按北京时间自然月分组。旧版 usage.daily 保留 UTC 日历日。
- 新增任务和覆盖仓库按创建时间统计。完成和暂停按最后更新时间统计，完成仅包含 done。CI 任务含成功回填、重跑与跳过记录。
- 报告问题是完成的 PR 审查所报告的问题条数。同一问题可能跨轮次重复。
- 模型用量只累计有请求计量的任务，推理 Token 包含在输出中，按任务更新时间归入窗口。
- 当前队列展示所有 running 与 queued 任务，排队时长从首次入队算起。正在运行的 PR 显示内存中的批次进度。常规任务和成功 CI 回填分开计数。模型占用、等待指本服务内的请求，无法反映上游 GPU 排队情况。
- 最近记录展示最近更新的 50 条任务。暂停记录保留全量并支持检索和分页。

## 发布范围

同时更新 src/dashboard.mjs、src/index.mjs 与 public/next 下的 HTML、CSS、JS、mark.svg。入口进程在启动时加载资源，单独复制前端文件不能更新已运行进程。用 node --test 验证接口汇总、进度、统计边界、页面资源和现有服务行为。
