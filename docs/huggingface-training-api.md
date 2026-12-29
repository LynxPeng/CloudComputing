# Hugging Face 资产导入与训练配置

本接口使用现有登录会话、任务调度、资产版本与 GPU 执行器。工作台已接入导入、进度、参数定义与执行配置查询。

## 使用流程

1. 提交模型和数据集导入任务，可同时提交。导入由 Kubernetes CPU Job 执行，不占 GPU 共享额度。
2. 轮询导入状态，成功后从 `outputs` 取出资产版本 ID。导入会把分支或标签固定为 Hub commit SHA，并记录文件哈希。
3. 创建训练任务，引用这两个固定版本；同一版本可以被多个实验或独立任务复用。
4. 查询实际配置和训练曲线。训练完成后继续使用现有检查点分叉、恢复、评估、导出接口。

七个训练阶段保持不变。`import-model`、`import-dataset` 是辅助任务，可独立提交或通过通用任务接口加入[实验草稿队列](../README.md#资产和实验队列-api)。可将导入的虚拟结果作为下游任务输入。启动队列后，导入成功并发布版本才允许依赖任务执行。

## 导入接口

### 模型

`POST /api/imports/huggingface/model`，返回 202 和普通任务对象，`id` 是任务 ID。

```json
{
  "repo_id": "hf-internal-testing/tiny-random-gpt2",
  "revision": "main"
}
```

支持公开仓库中的 Transformers `AutoModelForCausalLM` 与 BERT `AutoModelForMaskedLM`，需要本地可加载的 Tokenizer 和 safetensors 权重。检查架构、权重缺失、词表和部署的参数量预算。因果模型需要 EOS，双向 BERT 需要独立的 MASK、CLS、SEP、PAD，支持 WordPiece 的 `vocab.txt`。`revision` 可用分支、标签或 commit，省略时为 `main`。

当前不支持私有/受限仓库认证、远程自定义代码、仅 pickle 权重或量化模型。`token`、`trust_remote_code` 等未提供的参数返回 422；仓库访问、文件格式或模型兼容性问题使导入任务失败，并留下具体错误。训练 Job 只加载已导入的本地文件，不在训练中重新解析 `main`。

### 数据集

`POST /api/imports/huggingface/dataset`，返回 202。

```json
{
  "repo_id": "Salesforce/wikitext",
  "revision": "main",
  "subset": "wikitext-2-raw-v1",
  "splits": {"train": "train", "validation": "validation", "test": "test"},
  "fields": {"text": "text"},
  "max_rows_per_split": 32
}
```

`subset` 是 Hub 数据集配置名称。`splits` 的键为平台的 train/validation/test，值为 Hub split 名称，必须包含 train。`fields` 的方向是「平台输出字段 → Hub 源列名」，支持顶层字符串、数值和对话列表等 JSON 数据；例如 SFT 使用 `{"prompt":"instruction","completion":"output"}`，GRPO 使用 `{"prompt":"question","target":"answer"}`。缺失列会报错，不自动猜测映射。

`max_rows_per_split` 默认 10000，范围 1–1000000，限制每个源 split 读取的前 N 行，包含随后被过滤的空行。导入保留选定 split，不重新随机划分；省略 validation/test 时对应文件为空。映射字段含 null、空字符串或空列表的行会被过滤，数量记录在 `source.removed_empty`。`source.truncated` 记录是否达到行数截断；`counts` 是最终行数。训练 split 为空则失败。

数据通过 Datasets streaming 读取并物化为平台 `prepared_dataset` 资产。当前不执行 Hub 自定义 Python 数据集脚本，不提供用户侧任意 URL 或 Token 透传。

### 状态与产物

`GET /api/imports/{task_id}` 返回普通任务详情加 `progress`。初始化前为 null，随后包含：

```json
{
  "phase": "downloading",
  "updated_at": "2026-12-05T08:00:00+00:00",
  "resolved_revision": "commit-sha",
  "bytes_downloaded": 1234
}
```

`phase` 为 resolving/downloading/validating/complete/failed；模型另有 file、bytes_total，数据另有 split、rows、counts。失败时有 `error`。**最终完成以任务 `status=succeeded` 为准**，导入进度 complete 后控制器仍需登记资产。

模型输出 `format=model`；数据输出 `format=prepared_dataset`。`result.source` 和输出版本的 `metadata.source` 保存 provider、repo_id、requested_revision、resolved_revision、sha256，以及数据映射和截断信息。普通用户只能访问自己的任务与资产。取消、重试和日志使用现有 `/api/tasks` 接口；导入重试从头执行，不进行训练检查点恢复。

## 提交训练

下载已有权重后进行语言模型训练使用 `continue-pretrain`；`sft` 用于指令微调，`grpo` 用于奖励驱动的策略更新。`pretrain` 仍接受平台准备的随机初始化模型配置。

`POST /api/tasks`：

```json
{
  "stage": "continue-pretrain",
  "inputs": {"model": "模型版本UUID", "dataset": "数据版本UUID"},
  "config": {
    "steps": 8,
    "batch_size": 1,
    "gradient_accumulation": 2,
    "sequence_length": 32,
    "learning_rate": 0.001,
    "optim": "adamw_torch",
    "weight_decay": 0.03,
    "adam_beta1": 0.8,
    "adam_beta2": 0.95,
    "adam_epsilon": 0.0000001,
    "lr_scheduler_type": "cosine",
    "warmup_steps": 2,
    "max_grad_norm": 0.5,
    "gradient_checkpointing": true,
    "eval_steps": 2,
    "eval_batch_size": 2,
    "save_steps": 4,
    "save_total_limit": 3,
    "logging_steps": 1,
    "seed": 17,
    "data_seed": 23
  }
}
```

### 参数发现与校验

`GET /api/training/config-schema/{stage}` 返回 `{stage,schema,limits}`。`schema` 是该阶段的 JSON Schema，包含类型、枚举、范围和默认值，`additionalProperties=false`。前端使用它展示允许的参数；不要混入 UI 状态、资产引用、Hub 参数或其它阶段字段。

| 参数组 | 支持字段 |
| --- | --- |
| 步数与批次 | steps、batch_size、gradient_accumulation |
| AdamW | optim（adamw_torch/adamw_torch_fused）、learning_rate、weight_decay、adam_beta1、adam_beta2、adam_epsilon |
| 调度与梯度 | lr_scheduler_type（linear/cosine/constant/constant_with_warmup）、warmup_steps 或 warmup_ratio、max_grad_norm、gradient_checkpointing |
| 精度与随机性 | bf16、fp16、seed；data_seed 仅预训练/继续预训练/SFT 支持，GRPO 采样使用 seed |
| 数据加载 | dataloader_num_workers、dataloader_pin_memory |
| 保存与日志 | save_steps、save_total_limit、logging_steps |
| 预训练/继续预训练/SFT | sequence_length、eval_strategy（steps/no）、eval_steps、eval_batch_size |
| 预训练/继续预训练 | text_field、objective（auto、causal_lm、masked_lm），双向 BERT 可设 mlm_probability |
| 继续预训练/SFT | training_method（full、lora、qlora），低秩方法可设 lora_rank、lora_alpha、lora_dropout、lora_targets |
| SFT | prompt_template 或 chat_template |
| GRPO | prompt_field、chat_template、num_generations、max_prompt_length、max_completion_length、beta、temperature、top_p、top_k、repetition_penalty、num_iterations、epsilon、epsilon_high、scale_rewards、loss_type、rewards |

`steps` 是优化器更新次数；单 GPU 的有效批次为 batch_size × gradient_accumulation。`save_total_limit` 管理 Trainer 临时目录，已登记的快照保留供分叉和恢复。梯度裁剪阈值须大于 0。BF16 和 FP16 不能同时启用，设备不支持时执行器报错。所有数值必须有限，布尔值不能冒充整数。

显式指定验证参数但数据没有可用 validation 样本时失败；没有指定验证参数且 validation 为空时自动关闭验证，并写入实际配置。`eval_strategy=no` 不能再带 eval_steps/eval_batch_size。warmup_steps 与非零 warmup_ratio 不能同时使用；constant 不接受非零 warmup，需改用 constant_with_warmup。

SFT 显式 prompt_template 选择 prompt/completion 格式，显式 chat_template 选择对话模板，两者不能同时传入。未显式选择时沿用 Tokenizer 的 chat_template；最终 assistant 回答参与监督，前面的 prompt 被掩码。GRPO 不支持上述验证调度参数。

显式非空 chat_template 要求 SFT 数据使用 messages，对 GRPO 则要求 prompt 字段是对话列表；传入普通字符串格式会明确失败，避免模板实际未被使用。

未知字段、错误类型或枚举、互斥参数在提交时返回 HTTP 422。依赖模型、数据或设备的错误在执行阶段报告。QLoRA 在执行器内量化冻结的投影层，导入时仍需普通浮点模型。训练长度用 steps，暂不接受 epochs 或任意 Trainer 参数。参考[训练与评测配置](training-evaluation.md)中的示例、默认值和恢复约定。

### 查询实际配置

`GET /api/tasks/{task_id}/training-config`：

```json
{
  "task_id": "任务UUID",
  "attempt": 1,
  "requested": {"steps": 8},
  "effective": null
}
```

训练器完成数据准备和初始化后，effective 包含 requested、trainer_arguments、optimizer、optimizer_groups 和 data。参数组包含实际 betas、eps、weight_decay、初始 lr 等，不包含参数张量。完整配置也写入 `effective-training-config.json` 和最终 `result.effective_config`。学习率调度中的每一步实际值以指标 `learning_rate_used` 为准，不能把初始化 lr 当成全程不变。

模型长度受模型上下文上限约束，缺省 sequence_length 和 GRPO 生成长度会适配小模型；显式超过上限时报错。schema 展示通用默认值，模型相关最终值以 effective 为准。

## 部署与复验

导入 Job 使用训练镜像中的 Transformers/Datasets，但不请求 GPU。只有导入 Job 开启 Hub 网络访问，训练 Job 保持离线。本地部署目前限制模型 3000 万参数、batch 4、序列长度 512；这是部署预算，不代表支持任意大小的仓库。GRPO 的批次预算按 batch_size × gradient_accumulation 校验。导入还限制模型文件总大小 2 GiB、物化数据 256 MiB。

需要代理的环境可在执行配置 ConfigMap 中设置 `HUB_IMPORT_HTTP_PROXY`、`HUB_IMPORT_HTTPS_PROXY`、`HUB_IMPORT_NO_PROXY`；控制器将它们仅注入导入 Job，不影响 Kubernetes API 或离线训练。大小限制可通过 `HUB_IMPORT_HF_MAX_MODEL_BYTES`、`HUB_IMPORT_HF_MAX_DATASET_BYTES` 调整。变更 ConfigMap 后重启控制器，新建/重试任务使用新配置。不要把 Windows 的 localhost 代理地址直接交给 WSL Pod。

2026-12-05 实机验证：本机 Docker 双节点 kind 集群能直连 Hub，已完成模型/数据集真实导入及 RTX 5070 训练、恢复、评估导出。本机 WSL K3s 的直连 Hub 请求超时，Windows 代理仅监听回环地址；该集群导入任务会明确失败，需要配置 Pod 可达的正常网络出口。它的已有本地资产训练能力不依赖 Hub 网络。两套集群都在本机，没有使用远端 GPU；验证范围与任务 ID 见实施进度。

实现入口：`traincloud/huggingface_import.py`、`hub_api.py`、`training_config.py`。锁定 Transformers 4.57.6、Datasets 4.4.1、TRL 0.24.0、huggingface-hub 0.36.2。Hub revision 和下载行为参见 [Hub 文件下载接口](https://huggingface.co/docs/huggingface_hub/package_reference/file_download)，数据加载参见 [Datasets 加载接口](https://huggingface.co/docs/datasets/loading)。

实机脚本：`tests/verify_huggingface_training.py http://127.0.0.1:18088`，使用 SMOKE_EMAIL/SMOKE_PASSWORD 登录，管理员设置 SMOKE_PORTAL=admin。`--resume` 复用脚本已登记的任务。脚本验证模型与数据真实导入、来源固定、GPU 更新、AdamW 参数、逐步 cosine/warmup 学习率、裁剪阈值、验证间隔、检查点恢复，以及加载训练后模型进行评估并导出。
