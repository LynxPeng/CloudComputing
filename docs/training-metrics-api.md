# 训练监测与曲线接口

双向 BERT 的验证事件增加 `eval_masked_accuracy`，按参与掩码损失的位置统计正确率，取值为 0 到 1。LoRA 和 QLoRA 的参数及梯度统计覆盖实际参与训练的参数。总参数量、可训练参数量、训练方式和量化统计见[训练与评测配置](training-evaluation.md)。独立评测的分数与基线写入评估报告。

## SSE 实时事件

`GET /api/tasks/{task_id}/stream?attempt=1&after=0` 使用与任务详情一致的 Cookie 和 X-TrainCloud-Portal。未登录返回 401，其他租户的任务或不存在的执行返回 404。省略 attempt 时选取连接时的最新执行。Last-Event-ID 优先于 after。事件 ID 全局递增，单任务内可不连续。重连时保持相同的任务和执行次数。once=true 仅返回当前一批，最多 64 条。长连接每 10 秒发送注释心跳，周期性重查会话。

响应类型为 text/event-stream。每个 data 是单行 JSON，包含 id、attempt、kind、emitted_at、processed_at、payload 与 analysis。status 提供阶段与状态，log 提供字节 offset 和文本，metric 提供原始标量、单点 series 与异常步，usage 提供资源费率、等效秒数和费用，diagnostic 表示无法解析的记录，end 表示本次执行采集完成。disabled 或 closed 为无 ID 的控制消息。历史数据仍可通过 metrics/series 和 observations 查询。

Flink 以本次执行最新训练指标的时间为窗尾，按事件时间排序，保留近 30 秒至多 256 条训练记录。允许窗口内乱序，过期记录标记 late，验证和总结记录独立推送。mean_loss、mean_grad_norm、mean_steps_per_second、mean_tokens_per_second、mean_reward 仅统计有值的样本。

| 告警 | 默认触发条件 |
| --- | --- |
| nonfinite | 非有限值列表非空或非有限梯度比例大于零 |
| gradient_spike | 裁剪前梯度范数超过 GRAD_LIMIT，默认 10 |
| loss_rising | 最近三个损失值严格递增 |
| slowdown | 至少三个样本，最新步吞吐低于前面样本均值的 SPEED_RATIO，默认 0.25 |
| reward_flat | 最近三次奖励标准差均为零 |

告警仅用于诊断。采集器使用计费预留快照，排队时无 worker 用量。双机等效秒数为各 worker 实际运行秒数之和除以申请节点数。Flink 用总资源每小时积分乘等效秒数再除以 3600，四舍五入到六位小数。estimate 是当前估算，settled 后按结算秒数重算并通过 reconciled 与原账单比较。无法确认用量时为 null，最终费用仍以 billing 为准。

预训练、继续预训练、指令微调和 GRPO 共用指标记录器。`config.logging_steps` 为正整数，默认 1，表示每多少个优化器步记录一次；梯度累积的 micro-batch 不另算训练步。监测不会改变梯度或模型权重。梯度与参数统计读取当前训练进程的完整模型，适用于当前单 GPU Job 执行方式。

## 采集内容

| 类别 | 指标键 | 语义 |
| --- | --- | --- |
| 损失 | `loss`, `eval_loss` | 训练日志区间平均损失、验证损失；验证按现有 eval/save 周期运行 |
| 梯度 | `grad_norm`, `grad_norm_post_clip` | 裁剪前、裁剪后的 L2 范数 |
| 梯度统计 | `grad_rms`, `grad_abs_max`, `grad_zero_fraction`, `grad_nonfinite_fraction` | 裁剪后梯度的均方根、最大绝对值、零值比例、NaN/Inf 比例；统计有梯度的参数元素 |
| 参数 | `parameter_norm`, `parameter_rms` | 本步更新前可训练参数的 L2 范数与均方根 |
| 学习率 | `learning_rate`, `learning_rate_used`, `learning_rate/group_0` 等 | 框架日志学习率、本步实际使用的首组学习率、每个优化器参数组的学习率 |
| 时间与吞吐 | `step_seconds`, `elapsed_seconds`, `steps_per_second`, `tokens_per_second` | 最新采样步耗时、当前 attempt 累计墙钟时间、日志间平均步/Token 吞吐；包括相应区间的评估与保存开销 |
| 显存 | `gpu_allocated_bytes`, `gpu_reserved_bytes`, `gpu_peak_allocated_bytes` | 本进程 PyTorch 当前分配、缓存保留、attempt 内峰值，单位 bytes |
| GRPO | `reward`, `reward_std`, `kl`, `entropy`, `rewards/*`, `completions/*`, `clip_ratio/*` 等 | 保留安装版本 TRL 实际输出的标量；不适用或未输出的指标不补零 |

`step` 是训练全局优化器步数；完整恢复沿用源检查点步数，权重分叉从新训练开始。`timestamp` 为 UTC ISO 8601；`elapsed_seconds` 从当前 attempt 启动计算。GPU 指标为训练进程的 PyTorch 分配器数据，不是管理页面的整卡用量。

裁剪后梯度在 `on_pre_optimizer_step` 采集，该事件发生于裁剪后、优化器更新前；裁剪前范数由 Trainer 提供。该事件语义经项目锁定的 Transformers 4.57.6 源码核对，参见 [Hugging Face 回调文档](https://huggingface.co/docs/transformers/main_classes/callback)。开启梯度累积时记录的是累积后的梯度。完整参数和梯度统计增加采样开销，可增大 `logging_steps`。

NaN/Inf 序列化为 `null`，同时在 `invalid_metrics` 中列出指标名，不替换为 0；梯度异常比例保留可绘制的数值。验证日志不重复附加上一训练步的梯度。指标写入 attempt 的 `metrics.jsonl`，逐条提交，可在任务运行中读取；任务完成后沿用 MLflow 归档。

## 增量原始记录

`GET /api/tasks/{id}/metrics?attempt=1&after=0&limit=500`

```json
{"attempt":1,"metrics":[{"step":1,"loss":2.1,"learning_rate":0.0003}],"next_cursor":1}
```

- `attempt` 默认当前尝试；可以查询历史尝试。
- `after` 默认为 0，从首条记录向后分页。`limit` 默认 500，最大 10000。
- 后续请求使用上次 `next_cursor`。游标按完整 JSONL 行定位。同一步可能有训练、验证和总结三条日志，请勿将步数当作游标。
- 客户端以 `(task_id, attempt)` 隔离缓存，attempt 改变后从 0 重新读取。正在写入的半行会等待下一次查询；日志损坏行跳过并推进游标。
- 未开始写入时返回空数组；越权或超出任务 attempt 范围返回 404。

## 可直接绘制的曲线

`GET /api/tasks/{id}/metrics/series?attempt=1&keys=loss,eval_loss,grad_norm,learning_rate&max_points=1000&start_step=0&end_step=10000`

返回 `attempt`、`x_axis: "step"`、`sampling: "minmax"`、按指标名组织的 `series`，以及按指标名映射的 `invalid_metrics`（记录每个指标出现 NaN/Inf 的步数列表）。每条序列包含：

- `label`、`group`、`description`、`unit`：用于图例、分组、提示和单位。
- `count`：所选区间内有效原始点数；`sampled` 表示是否降采样。
- `latest`、`min`、`max`：该区间统计。
- `points`：`{step, value, timestamp, elapsed_seconds}` 数组。
- `invalid_steps`：该指标出现 NaN/Inf 的步数数组。

不传 `keys` 时自动发现全部数值指标。`max_points` 范围为 4–10000，默认 1000；超过上限时按点顺序分桶保留最小/最大值及首尾点。长序列采用渐进式 min/max 压缩，每条曲线内存至多保存约两倍 `max_points` 个候选点；保留极值，但不保证等间距采样。统计字段始终来自全部原始点。NaN/Inf 不进入曲线数值点，其步数随 `invalid_steps` 与顶层 `invalid_metrics` 一并返回。旧日志没有时间戳时返回 null。

接口统一使用 `/api/tasks/{task_id}/...` 路径，使用既有会话与任务归属权限。前端图表直接消费 `/metrics/series` 单接口（包含异常步数诊断），不再额外轮询 `/metrics`；后端不预先平滑数据，前端需要平滑时同时保留原始值。

## 实机验证

在部署了新版控制面及训练镜像的项目中，使用项目环境运行：

```powershell
./.conda/python.exe tests/verify_training_metrics.py http://127.0.0.1:18089
```

脚本提示输入已有账户，也可从 `SMOKE_EMAIL` / `SMOKE_PASSWORD` 读取。管理员设置 `SMOKE_PORTAL=admin`。它创建微型模型和数据，真实执行预训练、完整恢复、继续预训练、SFT 和 GRPO，检查运行期间指标可读、曲线字段、梯度范数关系、学习率和显存数据，结果保存于 `.smoke-results/training-metrics-20261205/verified.json`。

也可以使用独立 API 入口 `http://127.0.0.1:18088`。验证中断后加 `--resume`，脚本读取同目录的任务 ID，复用已提交任务继续验证。
