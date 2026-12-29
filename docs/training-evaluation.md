# 训练与评测配置

这些配置用于工作台的 JSON 模式或 `POST /api/tasks` 的 `config` 字段。模型、数据和可选基线的版本 ID 放在 `inputs`。按完整检查点恢复时仅指定原训练阶段与 `resume_checkpoint_id`，服务器沿用原始配置和输入。

## 离线试跑

在「发起任务 → 单个任务」选择阶段和评估指标，再从输入下拉框选官方示例。下表每行可独立运行。首次选用会登记到当前账号，后续复用同一内容版本。

| 阶段 | 模型 | 数据 | 配置 |
| --- | --- | --- | --- |
| 指令微调 | nanoGPT 风格 · GPT-2 | 英文加法指令 | `{"training_method":"lora","lora_targets":["c_attn"],"lora_rank":2,"steps":3,"save_steps":1,"sequence_length":32}` |
| 继续预训练 | Micro BERT · 因果解码器 | TinyStories | `{"training_method":"qlora","lora_targets":["query","value"],"lora_rank":2,"steps":3,"save_steps":1,"sequence_length":48}` |
| 继续预训练 | Micro BERT · 双向编码器 | 中文维基百科 | `{"objective":"masked_lm","mlm_probability":0.15,"steps":2,"sequence_length":64}` |
| 评估与交付 | Micro BERT · 双向编码器 | WikiText-2 | `{"metric":"masked_lm","split":"test","seed":42}` |
| 评估与交付 | nanoGPT 风格 · GPT-2 | 英文加法指令 | `{"metric":"f1","f1_average":"macro","target_field":"completion","max_new_tokens":4}` |
| 评估与交付 | nanoGPT 风格 · GPT-2 | MMLU | `{"metric":"mmlu","split":"test","few_shot":0}` |
| 评估与交付 | nanoGPT 风格 · GPT-2 | C-Eval | `{"metric":"ceval","split":"validation","few_shot":0}` |
| 评估与交付 | nanoGPT 风格 · GPT-2 | GSM8K | `{"metric":"gsm8k","max_new_tokens":64,"answer_extraction":"strict"}` |

要比较微调前后效果，可选训练输出作 `model`，选微调前的版本作 `baseline`。基线使用同一批记录与评分配置。对困惑度和掩码准确率，分词器不同会改变计分词元，建议使用相同分词器。仅离线测试样本的成绩无法代表完整基准。

## LoRA 与 QLoRA

`continue-pretrain` 和 `sft` 的 `training_method` 默认为 `full`。选择 [LoRA](https://arxiv.org/abs/2106.09685) 时冻结基座，更新两个低秩矩阵。选择 [QLoRA](https://arxiv.org/abs/2305.14314) 时，执行器另外对冻结的内部投影权重做 NF4 量化。

| 字段 | 默认值与范围 |
| --- | --- |
| `lora_rank` | 8，整数 1 到 256 |
| `lora_alpha` | 16，大于 0 且不超过 4096。权重增量按 alpha / rank 缩放 |
| `lora_dropout` | 0，范围为 [0, 1) |
| `lora_targets` | 省略时适配所有内部 Linear 和 GPT-2 Conv1D 层，跳过输出词表投影。指定时填写 1 到 64 个模块末级名称。GPT-2 可用 `c_attn`，BERT 可用 `query` 和 `value`，Llama、Qwen2 可用 `q_proj` 和 `v_proj` |

全参数模式不接收低秩参数。未知目标层在实际加载模型后报错。QLoRA 采用原生 PyTorch，每 64 个权重共享缩放系数，每字节存两个 4 位权重，中心化后的系数每 256 个一组量化为 8 位。前向计算按层解量化，反向按需重算。模型导入使用浮点 safetensors，词嵌入、归一化和输出词表投影保留浮点。继续使用原有优化器，未启用分页优化器。加载基座、反向重算和保存完整模型均需预留内存。

`GET /api/tasks/{id}/training-config` 的 `effective.data.adapter` 给出实际目标层、可训练参数量及量化权重统计。量化字节数只计算被量化层的缓冲区，显存峰值以监测指标为准。模型与检查点均含合并后的完整 HF 权重。完整恢复从原始基座加载独立的 `low_rank.safetensors`，校验基座版本和配置后恢复优化器、调度器、步数和随机状态。仅加载权重建立新的训练状态。供下载的模型不依赖适配器文件。

## 双向 BERT

在模型广场选择「BERT 双向编码器」，或设置 `prepare-model` 的 `architecture=bert_mlm`。新建 ByteLevel BPE 词表至少需要 263 个条目。导入标准 BERT 时使用 `model_type=bert`、`is_decoder=false`、可加载的掩码预测头以及带独立 MASK、CLS、SEP、PAD 的分词器。保留 `architecture=bert` 和 `micro-bert` 的因果解码语义。

预训练与继续预训练的 `objective` 默认为 `auto`，可显式指定 `masked_lm` 或 `causal_lm`。掩码训练读取 `text_field`，按序列长度分段并添加 CLS、SEP。默认抽取约 15% 的普通词元，各段至少抽一个。沿用 [BERT 的掩码策略](https://arxiv.org/abs/1810.04805)，选中位置按 80%、10%、10% 分别替换为 MASK、随机普通词元、保留原词元。其他位置不计入损失。`mlm_probability` 范围为 (0, 1]，训练按种子、轮次和样本索引刷新掩码，验证和评估固定掩码。

双向模型支持预训练、继续预训练及 `metric=masked_lm` 评估。SFT、GRPO 和生成评测需要因果模型。训练日志可查看 `eval_masked_accuracy`，评估报告给出 `masked_accuracy`、`masked_loss`、`correct_tokens` 和 `masked_tokens`。

## 官方数据与联网导入

「数据广场 → 官方数据集导入」打开可编辑的导入任务。也可以从 `GET /api/examples` 取对应的 `metadata.import_config`，按[导入接口](huggingface-training-api.md#数据集)提交。样本及预设固定仓库提交，原始行索引、许可链接、署名及变更记录见[数据文件](../traincloud/fixtures/datasets)和[构建脚本](../examples/build_official_datasets.py)。每个分集默认最多读取 10,000 行，MMLU 预设为 20,000。字段映射后会跳过空值，实际数量见 `counts`。大库受部署的物化字节限制。

| 来源 | 离线选取与联网范围 | 许可 |
| --- | --- | --- |
| [TinyStories](https://huggingface.co/datasets/roneneldan/TinyStories) | 离线测试集与验证集取自不同的原验证记录。联网预设只导入 train、validation | CDLA-Sharing-1.0 |
| [WikiText-2](https://huggingface.co/datasets/Salesforce/wikitext) | `wikitext-2-raw-v1`，保留 train、validation、test | CC BY-SA 3.0 |
| [中文百科](https://huggingface.co/datasets/wikimedia/wikipedia) | `20231101.zh`，离线选取不同文章首段并保留原文链接，联网预设只导入 train | CC BY-SA 3.0 |
| [GSM8K](https://huggingface.co/datasets/openai/gsm8k) | main 的 train、test，保留 question、answer 并映射为 prompt、completion | MIT |
| [MMLU](https://huggingface.co/datasets/cais/mmlu) | 离线高中地理，联网预设为 all。dev 映射到 train，保留 validation 和 test | MIT |
| [C-Eval](https://huggingface.co/datasets/ceval/ceval-exam) | 默认初中数学，可更换科目。dev 映射到 train，val 映射到 validation。公开测试集没有答案 | CC BY-NC-SA 4.0，仅限非商业用途 |

## 评测指标

`evaluate` 任务输入为 `model`、`dataset` 和可选的 `baseline`。默认 `metric=perplexity`。常规分集可选 train、validation、test，默认 test。可指定 `max_samples` 取分集前 N 条，范围为 1 到 1,000,000。所选分集为空、配置含无关字段、标签错误或插件失败时会明确报错。

| metric | 评分口径 |
| --- | --- |
| `perplexity` | 对因果模型按有效词元加权计算平均负对数似然，取指数。越低越好 |
| `masked_lm` | 仅统计掩码位置，主指标为正确词元比例。种子默认 42 |
| `exact_match` | 去掉两端空白后逐条精确匹配 |
| `f1` | `f1_average=token` 按词元重复次数计算重叠 F1 后逐样本平均。分类模式按完整标签计算 [macro、micro 或 weighted F1](https://scikit-learn.org/stable/modules/generated/sklearn.metrics.f1_score.html) |
| `bleu` | 单参考、语料级 [BLEU](https://aclanthology.org/P02-1040/)。裁剪 n-gram 命中次数并加入长度惩罚，`bleu_order` 为 1 到 4，默认 4，短输出按有效阶数计算，无平滑 |
| `rouge` | 逐样本计算 [ROUGE](https://aclanthology.org/W04-1013/) 的一元、二元重叠和最长公共子序列 F1 再取平均，主指标为 `rougeL` |
| `weighted` | `weights` 可包含 exact_match、f1、bleu、rougeL。按非负权重之和归一化，至少一项大于零。默认等权组合精确匹配与词元 F1 |
| `python` | 自定义标量和分数方向，见下节 |

生成类文本指标默认读取 `prompt_field=prompt` 与 `target_field=completion`，提示模板包含且只包含一个 `{prompt}`。默认模板在提示后换行。贪心生成最多 16 个新词元，可用 `max_new_tokens` 调整。长提示只保留容纳生成长度的末尾部分。词元 F1、BLEU、ROUGE 可设 `lowercase` 和 `tokenization`。auto 逐个切分汉字并保留标点，char 逐个切分非空白字符，whitespace 按空白切分。比率存为 0 到 1 的数值。

## Python 评测函数

只在可信环境给 API 和控制器开启 `ALLOW_PYTHON_METRICS=true`。工作台管理员可上传 UTF-8 的 .py 文件。API 使用 `POST /api/evaluation/metrics`，JSON 的 `source` 最长 32,768 个字符。控制面静态解析后返回 `plugin_id`、`sha256` 和 `functions`。

```python
def metric(predictions, references, rows, parameters):
    tolerance = parameters.get("length_tolerance", 0)
    hits = sum(abs(len(a) - len(b)) <= tolerance
               for a, b in zip(predictions, references, strict=True))
    return hits / len(rows)
```

把返回的插件 ID 和摘要分别填到 `plugin_id` 和 `plugin_sha256`，设置 `metric=python`、`function=metric`、`parameters={"length_tolerance":2}`。默认 `higher_is_better=true`。评估 Job 重新校验文件摘要，按关键字传入生成文本、参考答案、原始记录和参数。每个被测模型调用一次，返回一个有限实数。异常、非数值和无穷值均会使任务失败。插件具有工作进程的代码执行权限，静态校验无法隔离不受信任的代码。普通用户可用 `weighted` 自定义评分。

## 基准评测

三个基准均从选定的已处理数据集读取有标签的 validation 或 test。默认 `few_shot=0`、`prompt_style=compact`，可选 standard 添加任务说明。示例只取 train 中同科目的不同题目，排除本次评测题。题目或示例超出上下文会报错，请减少示例、缩短生成长度或使用长上下文模型。MMLU 与 C-Eval 最多 5 个示例，GSM8K 最多 8 个。

- [MMLU](https://github.com/hendrycks/test/blob/master/evaluate.py) 读取 question、四项 choices、answer 和可选 subject。标签是从 0 开始的索引或 A 到 D。默认评测 test。
- [C-Eval](https://github.com/hkust-nlp/ceval) 读取 question、A、B、C、D、answer，可用 subject 指定科目。默认评测 validation。两个选择题基准比较四个选项字母完整后缀的条件对数概率之和，取最高分。
- [GSM8K](https://github.com/openai/grade-school-math/blob/master/grade_school_math/dataset.py) 读取 question 和 answer。贪心生成默认最多 64 个新词元。`answer_extraction=strict` 接受单独数值或最后一个 `####` 后的数值，支持负数、小数和千分位。`last_number` 在缺少标记时取最后一个数值。无法解析的预测计错，并记录 `unparsed`。

报告包含 `primary_metric`、`higher_is_better`、`config`、`available_samples`、实际版本、`metrics` 和可选 `baseline`。基准中 `accuracy` 按所有题统计，`macro_accuracy` 对各科准确率等权平均，`subjects` 给出分科题数、正确数和准确率。离线小样本、已知导入截断和评估取前 N 条会标记 `sample_only`。是否覆盖完整题库还取决于所选数据版本、科目、分集和过滤条件。比较外部成绩前请核对这些条件以及提示格式和示例数量。
