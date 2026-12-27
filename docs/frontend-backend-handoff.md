# TrainCloud 前后端交接文档

## 个人数据集上传

两个普通用户入口共用 `/api/datasets/uploads`。服务端从会话解析账号，不接受调用方传入租户、存储路径或 Hadoop 用户名。读写须满足现有登录和写请求头规则。个人与公共会话独立，访问其他账号或用途的上传记录返回 404。

1. GET 前缀返回 hdfs 和 uploads。列表只含本人未完成的记录。POST 前缀传 filename、size、fingerprint 和 draft，draft 可传 name 或本人的数据集 collection_id。切片和指纹算法同下方管理员流程。
2. PUT /{uid}/parts/{part}?digest=本片小写摘要，原始二进制，按 4 MiB 递增。GET /{uid} 返回进度，uploaded 表示服务端已确认字节。重新选择文件后核对大小与指纹。DELETE /{uid} 清理该会话，不允许删除已保存版本。
3. POST /{uid}/complete 接受请求后返回 202。轮询 GET /{uid}，merging、verifying 以 verified 显示阶段进度。failed 可重新提交，invalid 需更正文件。saved 时直接使用 result.asset_id 和 result.version_id，重复提交 complete 复用结果。任务 inputs.source 使用 version_id。
4. 启用 HDFS 时，旧 POST /api/datasets 也使用私有目录，最大 16 MiB。HDFS 错误不触发共享卷重试。未启用 HDFS 的旧部署保留直传。浏览器计算指纹需要 HTTPS 或 localhost。

## 管理员维护广场

`/admin/gallery` 使用管理端会话和写请求头。GET /api/admin/gallery 返回 items、engines 与 hdfs。每个条目包含 id、kind、name、description、published、version、updated_at 和 payload。

POST /api/admin/gallery 新建时省略 id 和 version，编辑时两个字段都传入。kind 为 architecture 时传 recipe（engine、n_layer、n_embd、n_head、n_positions、vocab_size），dataset 时传 language、category 和首次上传或替换时的 upload_id。兼容传入 16 MiB 内的 content，不能和 upload_id 同传。返回 id、version、published。POST /api/admin/gallery/{entry_id}/publication 传 version 和 published。版本变化返回 409，HDFS 写入失败返回 503。

分片接口前缀为 `/api/admin/gallery/uploads`。所有操作要求管理员身份，仅本人能读写会话。管理列表的 uploads 返回本人未保存的上传记录。

1. POST 前缀，传 draft（数据集表单，省略 content、upload_id）、filename、size 和 fingerprint。单文件 1 字节至 1 TiB，按 4 MiB 切片，最后一片可不足。指纹是所有分片的小写 SHA-256 十六进制字符串依序拼接，再对拼接文本计算 SHA-256 小写十六进制值。
2. GET /{uid} 查看状态。续传先核对大小与指纹。以 uploaded 字节为起点，按顺序 PUT /{uid}/parts/{part}?digest=本片摘要，part 从 0 开始，Content-Type 为 application/octet-stream。相同内容重试安全。请求发送进度和服务端确认量分开显示。
3. POST /{uid}/complete 返回 202，轮询 GET /{uid}。uploading 表示传输中，merging 和 verifying 分别显示合并、回读进度 verified/size。failed 可重试 complete，invalid 需放弃并改正文件。API 重启后可以再次提交 complete，同一会话只允许一个合并进程。
4. ready 时使用 upload_id 保存表单。保存后状态为 saved，重复提交同一上传返回原结果。保存冲突先重新读取条目，并明确核对新版本。DELETE /{uid} 放弃未保存的记录并清理其临时目录，合并中或保存后拒绝删除。

对外目录只列已上架条目。架构条目 id 与底层 engine 分离。模型准备提交 gallery_id、gallery_version、architecture（对应 engine）、shape 及 vocab_size。未带条目引用的自定义配置仍需有对应引擎上架。旧任务从已保存配置运行。

## 七阶段流水线

工作台「全部七阶段」保留已选的固定版本。增删阶段时显式选择的上游引用跟随原阶段，移除来源后需重新选择。评估基线默认留空。核对表展示提交时使用的数据与模型来源，点击阶段名称可回到对应设置。操作示例见[用两个数据集串联七阶段](../README.md#用两个数据集串联七阶段)。

GRPO 表单默认将 256 个词元分为 224 个提示词元和 32 个生成词元。表单检查部署限制、已知模型的上下文和生成组大小。精确匹配评估使用已有的 `prompt_template` 与 `target_field` 配置。单序列因果训练、GRPO 采样和新产物的分词器均使用 `input_ids` 与 `attention_mask`，避免 GPT-2 将分段编号当作额外的词嵌入。

双机任务按每个节点核对容器资源。任务完成后只有 `distributed.replicas` 的进程编号齐全、节点互异、步数与总步数匹配且权重摘要一致时，详情才显示同步证据。任务配置只代表请求，实际读取方式以结果的 `sample_source` 为准。

未手动选中任务时，实验详情跟随正在执行或提交的任务。交接时显示下一条等待任务，有失败时保留排查入口，全部成功后展示最后一项结果。GRPO 概览优先显示总奖励和奖励标准差，其他原始曲线仍可按组查询。生成样例的 `step` 表示采样时已经完成的更新步数。只有内置精确匹配奖励按 0 和 1 标识是否命中，其他奖励按数值展示。

## 模型广场与数据广场

用户入口为 `/gallery/models` 与 `/gallery/data`，管理员入口加 `/admin` 前缀。登录后 `GET /api/gallery` 返回 architectures、sources、storage。只浏览不登记资产。`POST /api/gallery/{source_id}/use?revision=内容摘要` 返回本人的 asset_id 和原始版本 id。重复选用同一版本复用 ID，旧版本请求返回 409。使用入口会话与标准写请求头。

原始版本传给 prepare-data 的 inputs.source。fields 键为输出列，值为源列。trim、deduplicate、shuffle 默认开启。prepare-model 支持 architecture 为 gpt2、bert、llama、qwen2，shape 包含 n_layer、n_embd、n_head、n_positions。旧 GPT-2 配置仍接受 gpt2 对象。预训练引用 model_config，数据集与模型配置的依赖通过原子实验的 task_index 绑定。详见[广场说明](../README.md#模型广场与数据广场)。

## 管理员组件管控

`/admin#components` 调用 `GET /api/admin/components`。items 中的 actions 决定按钮，expected 是操作时必须回传的目标。数据缺失或过期时隐藏指标。history 展示最近 20 条记录，active 为活动任务数。详见[操作范围与安装](../deploy/ops/README.md)。

`POST /api/admin/components/actions` 使用管理端会话和写请求头，传入 UUID request_id、component、action、expected、组件显示名 confirmation 和 2 至 160 字的 reason。202 表示已受理。按 id 查询操作记录，queued、running 为未完成，succeeded、failed 和 unknown 分别表示成功、失败和待核实。状态冲突返回 409，刷新后重新确认。客户端不自动重发。

## 实时监测 S1～S5

任务详情通过带入口会话的 fetch 订阅 [SSE](training-metrics-api.md)，同一执行共用一条连接。重连沿用最后事件 ID。运行中每条曲线展示最近 600 点，日志保留末尾 65536 个字符。8 秒无数据恢复原查询，收到 end 后刷新历史曲线和日志。警告按类型显示最新触发步，积分区分预估与结算。切换任务或执行时终止旧连接。

## 双机训练和 HDFS

`GET /api/training/config-schema/{stage}` 仅在已启用的环境向预训练、继续预训练、SFT 返回相应字段。可独立设置 `config.workers` 为 1 或 2，`config.dataset_storage` 为 `shared` 或 `hdfs`。双机时每节点各一个容器，批大小和 resources 按容器填写。完整恢复沿用原配置。任务的 `message` 区分 Kueue 等待和租户限额，成功后 `result.distributed.replicas` 给出节点、rank、步数和模型摘要，`result.hdfs` 给出分集路径、摘要和字节数。账单的资源列按合计返回，seconds 等于各容器运行秒数之和除以申请节点数。

前端视觉设计见 [TrainCloud 设计文档](../DESIGN.md)。其中包含 Logo 源文件、任务状态配色、训练曲线和集群监控的显示规则。

## 个人租户与训练计费

普通用户进入 `/billing`，管理员进入 `/admin/billing`。沿用登录 Cookie 和入口请求头。用户端只查询本人，管理端通过 `GET /api/admin/users` 选择账号。账单每 15 秒刷新，任务状态 `waiting` 也可能表示正在等待租户额度，详情展示后端返回的 `message`。

- `GET /api/billing?tenant_id=<账号 UUID>&offset=0&limit=20` 默认查询当前账号。普通用户指定其他账号返回 403。返回 `policy`、当前占用 `occupied`、累计资源时长和积分，以及按准入时间倒序分页的 `items`。总计覆盖全部页面。积分、秒数与小时数用十进制字符串传递。未结算记录的 `settled_at` 为 null，结算后 `credits` 仍为 null 表示缺少有效计时。每行按 `run_id` 与 `attempt` 唯一标识。
- `PUT /api/admin/tenants/{tenant_id}` 仅管理员可用，附带 `X-TrainCloud-Request: 1`。提交 `enabled` 和完整 `policy`，成功返回 204。遗漏的策略字段恢复默认值。并发上限为正整数，GPU 额度允许 0，四项单价为 0 到 1000000 的整数。禁止停用管理员。变更前后策略、操作者、目标账号和时间写入 `tenant_policy_change`。
- 任务申请资源超过单租户上限返回 422。重试接口限定任务所有者，跨账号返回 404。任务取消保留管理员权限。详细规则见[租户与训练计费](../README.md#租户与训练计费)。

## 前端视觉迁移进度

登录、工作台、模型与检查点、数据集、评估报告、任务与实验、任务创建与流水线、集群管理和账号管理已接入「晴空珊瑚」配色与直角网格。登录页按最新要求使用浅灰色 SVG 直线网格，白色面板内保留横版标志和表单。窄屏导航与浏览器标签使用独立图标。发布镜像只复制 `web` 目录，更新 [Logo 源文件](brand/) 时需同步 [前端静态文件](../web/public/assets/) 中的两份 SVG。

全站优先使用本地思源黑体简体中文版，缺字时按字符范围加载本站 WOFF2 可变字重分片。分片由 [生成脚本](../web/scripts/subset_fonts.py) 从 Adobe Source Han Sans SC 2.005 制作，按 [OFL](../web/public/assets/SourceHanSans-LICENSE.css) 将修改后的字体内部名称改为 TrainCloud Sans。Vite 构建直接复用分片，独立更新时才需要原始 TTF 和 FontTools。构建产物的字体文件名带内容哈希，Web 容器为其配置一年缓存。

本地 Chrome 未安装该字体，使用生产构建、模拟接口和与 Web 容器一致的字体缓存响应头，统计 WOFF2 响应体。登录页冷启动 1 个请求，共 32,484 字节。示例工作台冷启动 2 个请求，共 76,652 字节。从登录页进入工作台只需再传输 44,168 字节。刷新两页均未再次请求字体。实际用量随任务名、账号及资产名称变化。延迟字体响应 2.4 秒及返回 503 时，系统回退字体均能显示文字。

工作台按真实状态统计运行中的任务。训练曲线按指标固定颜色，对原始记录中 `invalid_metrics` 标记的异常步断线，并从下一段重新计算平滑值。原始记录未覆盖的区间无法仅凭降采样曲线判断异常。集群页分别显示物理 GPU 采样和调度额度。

本地已通过前端测试与生产构建。浏览器检查使用模拟接口，覆盖普通用户和管理员、320 至 1440 px 的五种窗口宽度，以及空数据、长名称、资源等待、上游受阻、异常指标和请求失败后的刷新。本轮未连接真实集群，未做线上发布验收。

## 官方示例

在模型分支图、资产列表或单任务输入中选择[官方示例](../README.md#官方测试示例)。分支图根节点的 `example_id` 及资产版本的 `metadata.source.provider = traincloud` 标识示例来源。任务表单按数据字段过滤，SFT 和精确匹配评估需要 `prompt`、`completion`，GRPO 需要 `prompt`。目录无法加载时仍可选择个人资产。

1. 登录后调用 `GET /api/examples` 获取 `id`、`kind`、`name`、`description`、`revision` 和 `metadata`。浏览不改变资产计数。
2. 调用 `POST /api/examples/{example_id}/use?revision={revision}`，携带写请求头。成功返回 200，`asset_id` 用于查看资产集合，`id` 是任务输入版本。未知示例返回 404，缺少版本返回 422，版本过期或存储校验失败返回 409。按错误信息刷新目录或检查存储。
3. 用返回的版本 UUID 填充 `inputs.model`、`inputs.dataset` 或 `inputs.baseline`。示例登记与任务提交分开，提交失败时可直接复用已登记版本。相同账号重复选用同一内容，返回原版本并保留个人改名。其他账号单独登记，使用相同文件。更新示例会新增版本，已提交任务仍引用原版本。

## 联调入口

普通用户从 `/` 登录，管理员从 `/admin` 登录。管理端的账号管理和工作台分别为 `/admin/users` 和 `/admin/workspace`。模型、数据集、任务和报告分别使用 `/models`、`/datasets`、`/tasks`、`/reports`，管理端在这些路径前加 `/admin`。刷新与重新登录保留所在分区和页面。

登录请求仅提交 `email` 和 `password`，管理员创建用户时还须填写 `username`。用户从登录页进入注册，按需加载本地 ALTCHA 组件，通过 `GET /api/auth/registration-challenge` 获取两分钟有效的挑战，验证后的 `payload` 填入 `captcha_token`，注册时提交 `email`、`password`、`captcha_token` 和可选的 `username`。密码为 9 至 128 个字符，确认密码仅在浏览器校验。30 分钟内点击 `/#activate=…` 后，页面读取令牌并移除地址片段，自动向 `POST /api/auth/activate` 提交 `token`，成功后回到登录页并预填邮箱。换绑邮箱仍需手动确认。注册按钮提交期间禁用，成功后显示收件地址与 60 秒倒计时。同一标签页刷新保留倒计时。重发调用 `POST /api/auth/resend`，提交原邮箱，浏览器自动附带专用 Cookie。成功后旧链接失效，30 分钟截止时间不变。409 提示占用，410 提示重新申请，429 提示操作过于频繁，503 提示稍后重试。

右上角「个人资料」对应 `/profile` 或 `/admin/profile`。更新用户名后同步账号菜单。更换邮箱时验证当前密码，确认新邮箱或改密后重新登录。接口、邮件服务和历史账号处理见 [账户与登录 API](../README.md#账户与登录-api)。

网页 API 从登录到退出始终携带 `X-TrainCloud-Portal: user` 或 `X-TrainCloud-Portal: admin`。两个入口分别使用 `traincloud_user_session` 和 `traincloud_admin_session`，只在同一入口的标签页间广播会话变化。当前入口没有有效会话时返回 401。正确凭据用在错误入口时登录返回 403，已有会话保持不变。脚本和 Apifox 可始终省略入口，使用独立的 `traincloud_session`。

浏览器直接下载资产和导出模型时，链接携带 `?portal=user` 或 `?portal=admin`。查询参数与请求头冲突时返回 400。服务端始终校验所选会话的角色和资源访问权限。

在 Apifox 的 **CloudComputing → main → 接口管理 → TrainCloud** 中按业务目录查找接口。先用「登录与会话」核对账号和角色，再请求 `GET /api/overview` 和 `GET /api/tasks`。环境选择、请求头和 Cookie 设置见 [Apifox 使用与同步指南](apifox.md)。

联调时记录 Git 提交、环境、请求方法与路径、预期状态和脱敏后的实际响应。部分接口尚未定义完整响应结构，遇到空 Schema 时结合后端实现和真实响应核对字段。修改接口时一并更新 [OpenAPI 文件](../reference/TrainCloud.openapi.json)、前端调用与类型，以及本文对应小节。

下文保留各阶段交接记录。历史镜像和地址仅代表对应日期的验证环境。

## 任务容器配置

登录后请求 `GET /api/container-capacity`。返回按阶段索引的 `gpu_resource` 和 `capacities`。缺少阶段表示未开放。每个容量组合来自同一台节点的可分配总量，CPU 向下取整。相同容量只展示一次。API 缓存节点信息 10 秒，不返回节点名称或地址。空数组表示没有符合要求的节点。容量未知时返回 null，界面提示容量未知，由 Kubernetes 处理调度。

例如，申请 2 核、3.5 GiB 内存和 5 GiB 临时磁盘时提交以下字段。

```json
{"resources":{"cpu_cores":2,"memory_mib":3584,"disk_mib":5120}}
```

| 提交入口 | 传参 |
| --- | --- |
| `POST /api/tasks` 与 `POST /api/experiments/{id}/tasks` | 顶层传 `resources`，可与 `resume_checkpoint_id` 同用 |
| `POST /api/experiments` | 传入 `tasks[]` 批量原子创建时，每个任务项单独传 `resources`，与 `config` 同级 |
| `POST /api/imports/huggingface/model` 和 `dataset` | 请求体传 `resources`，与 `repo_id` 同级 |

三项必须同时填写且为正整数。禁止额外字段或在 `config` 内嵌套资源；格式无效、阶段未开放或已知没有单台节点可同时满足三项时返回 422。省略 `resources` 时按阶段默认资源填充。解析后的资源保存在 `run.resources`（含 `cpu_cores`、`memory_mib`、`disk_mib`、`gpu_resource`），重试沿用已保存的资源，新建断点续训任务可另选资源。

[推荐逻辑](../web/src/shared/domain/resources.ts) 在浏览器内计算。数据处理参考上传大小或样本行数。模型准备按 GPT-2 配置估算参数量。训练和评估参考已登记的参数量、模型包大小、批量、序列长度和加载进程数，GRPO 还考虑生成条数和长度。多阶段实验可沿用上游模型配置估算，断点续训读取原任务配置。缺失信息时采用阶段初值并说明依据。模型参数、激活值和数据处理的内存开销均为经验估算，不能保证任务不会超出内存或显存。临时磁盘不包含共享产物。详见 [README](../README.md#容器配置)。

## 2026-12-12 前后端联调

本机工作台为 [TrainCloud](http://127.0.0.1:18089/)，开发服务器默认代理到 18088。Web 镜像为 `unified-20261212-r2`，API、控制器和训练镜像为 `hf-20261205-r4`。

- 模型和数据集列表已提供「从 Hugging Face 导入」。独立导入调用专用接口，加入队列或指定输出资产时调用通用任务接口。导入任务可向同队列后续任务提供模型或数据集。七阶段模板只列原七个训练阶段。
- 两种训练表单共用 `TrainingFields` 和阶段 Schema。清空可选字段会从请求中移除该键。GRPO 的奖励类型变化时重建对应参数，保留权重。任务的「运行配置」可对比请求值与执行器采用的参数。
- 在浏览器提交继续预训练后，已核对 3 步真实 GPU 更新、权重衰减、检查点与曲线。模型和数据集导入均返回 202，WSL K3s 随后报告网络不可达。页面已验证可查看失败详情并重新运行。成功导入链路的历史验收环境是本机 kind，详见实施进度。

## 后端落实与前端接入契约（2026-12-05）

### Hugging Face 资产与训练参数：本次交接

完整请求、响应、参数与错误语义见 [Hugging Face 训练接口](huggingface-training-api.md)。

| 用户操作 | 接口与页面行为 |
| --- | --- |
| 导入模型 | `POST /api/imports/huggingface/model`，填写 repo_id、revision；创建任务后轮询状态 |
| 导入数据 | `POST /api/imports/huggingface/dataset`，填写 repo_id、revision、subset、splits、fields、max_rows_per_split；字段映射方向为平台字段到源列 |
| 查看导入 | `GET /api/imports/{task_id}`，展示 progress.phase、下载信息/行数与 error；以任务 succeeded 为最终完成条件 |
| 选择训练输入 | 取导入任务 outputs 中 format=model/prepared_dataset 的版本 ID，传给现有 `/api/tasks` 的 inputs.model/inputs.dataset；不可把 Hub 名称当作版本 ID |
| 配置超参数 | `GET /api/training/config-schema/{stage}` 获取允许字段、默认值、枚举和范围；按阶段生成/筛选表单，提交前移除其它阶段和 UI 专用字段 |
| 查看实际参数 | `GET /api/tasks/{task_id}/training-config`，effective 初始化前为 null；初始化后可显示实际 Trainer、优化器和数据配置；动态学习率读取指标曲线 |
| 错误反馈 | 422 的 detail 显示到相应字段；模型/数据/设备相关执行错误读取任务日志，导入另有 progress.error |

任务阶段类型需增加 `import-model` 和 `import-dataset`，分别显示「模型导入」「数据集导入」。它们是辅助任务，不要把原七阶段训练流程改成九阶段。任务列表、队列、状态筛选与详情须能识别辅助任务；这些任务不显示训练超参数或 loss 面板。

资产详情可展示版本 metadata.source 中的 Hub 仓库、固定 commit、数据字段映射、最终行数及截断标记。导入后的同一版本可用于多个实验，不需要重复下载。

详细训练参数现已采用严格白名单。旧表单若提交了未实现参数、错误类型、互斥配置或阶段无关字段，会得到 422。不要以重试、删除用户设置或改为默认值来掩盖错误。SFT 的 prompt_template 与 chat_template 二选一；GRPO 的奖励依旧由用户选择和配置。没有提供 LoRA/QLoRA、量化、epochs 或私有 Hub Token 字段。

### 训练监测图表：前次交接

**目标**：用户训练时能够同时查看损失、梯度、参数范数、学习率、性能与显存曲线；GRPO 任务额外显示实际产生的奖励和策略指标。入口沿用任务详情的「训练指标与资源」，任务概览可以保留核心指标摘要。

#### 已完成与待接入

| 内容 | 状态与接手工作 |
| --- | --- |
| 预训练、继续预训练、SFT、GRPO 采集 | 已完成，共用记录器；新启动任务使用新版训练镜像 |
| 原始指标增量读取 | 已完成，兼容原 `/metrics`；前端可以读取游标和历史 attempt |
| 曲线接口与指标元数据 | 已完成，支持动态发现、区间筛选与降采样 |
| 前端数据请求 | 已接入任务指标与曲线查询，临时请求失败保留最后一次结果 |
| 图表组件 | 已按组显示多张图表，历史尝试不回退到当前尝试的原始记录 |
| TypeScript 类型 | 已接入曲线与异常指标类型 |
| 训练表单 | 已接入 logging_steps 和分阶段参数配置 |

后端入口为 `traincloud/api.py`，曲线整理为 `traincloud/metric_series.py`，采集为 `traincloud/training.py`，GRPO 复用同一记录器。详细字段定义见 [训练监测接口](training-metrics-api.md)。

#### 推荐图表分组

以下是前端接入建议；同组量纲相近的曲线可以叠加，不同量纲分图显示。核心训练指标默认可见，其余按分组展开或选择。

| 图表 | 指标键 | 呈现要点 |
| --- | --- | --- |
| 训练与验证损失 | `loss`, `eval_loss` | 验证点比训练点稀疏，按实际 step 绘制 |
| 梯度范数 | `grad_norm`, `grad_norm_post_clip` | 图例明确「裁剪前」「裁剪后」 |
| 梯度统计 | `grad_rms`, `grad_abs_max` | 与范数分图，保留数值差异 |
| 梯度比例 | `grad_zero_fraction`, `grad_nonfinite_fraction` | 后端值为 0–1，展示时可转换成百分比 |
| 参数统计 | `parameter_norm`, `parameter_rms` | 更新前可训练参数统计，不能标为参数更新量 |
| 学习率 | `learning_rate_used`, `learning_rate`, `learning_rate/group_*` | 默认本步实际使用值，参数组可选；小数使用科学计数法 |
| 训练性能 | `step_seconds`, `steps_per_second`, `tokens_per_second` | 耗时与吞吐分图，单位分别为秒、步/秒、Token/秒 |
| 显存 | `gpu_allocated_bytes`, `gpu_reserved_bytes`, `gpu_peak_allocated_bytes` | 转换为 MiB/GiB；这是训练进程数据，不是整卡用量 |
| GRPO 奖励 | `reward`, `reward_std`, `rewards/*` | 根据接口实际存在的指标生成选择项 |
| GRPO 策略与生成 | `kl`, `entropy`, `clip_ratio/*`, `completions/*` | 不要求所有配置都输出这些指标 |

接口 `group` 包括 `loss`、`gradient`、`parameter`、`optimizer`、`performance`、`resource`、`grpo`、`other`。未登记的框架指标可能归入 `other`，标签回退为原始键名。前端保留未知指标的可选入口，不把未知指标当成接口错误。当前吞吐量的 `unit` 仍为 `scalar`、`learning_rate/group_*` 的 `group` 可能为 `other`，前端可按上述键名补充单位和分组。

#### 首次加载与实时更新

推荐以曲线接口作为图表数据源，原始接口用于异常诊断或需要逐条数据的功能。

1. 先获取任务详情，确定当前或用户选择的 `attempt`。
2. 首次请求 `/api/tasks/{id}/metrics/series?attempt=1&max_points=1000`，不传 `keys`，发现该任务已有指标。
3. 以响应中的 `series` 构造图表；横轴使用 `points[].step`，不使用数组下标。`latest/min/max/count` 直接读取响应，不从降采样点重新计算。
4. 运行期间建议每 2.5–5 秒刷新可见图表。指定 `keys` 可以减少返回量；运行初期可继续全量发现，避免漏掉较晚出现的验证指标。
5. 任务进入终态后进行最后一次刷新；失败/取消任务保留已有曲线。切任务或 attempt 时取消旧请求并清空对应视图，避免迟到响应覆盖新任务。
6. 短暂请求失败保留已有图表，并提供简短重试状态。401 使用现有登录处理；404 显示任务或尝试不可用；422 表示查询参数不合法。

暂停后台页面轮询，避免多个请求重叠。若用户调整步数区间，使用包含边界的 `start_step` / `end_step` 重新请求；`end_step` 不得小于 `start_step`。默认曲线覆盖整个 attempt，而非末尾 500 条。

曲线请求示例：

```http
GET /api/tasks/{id}/metrics/series?attempt=1&keys=loss,eval_loss,grad_norm,grad_norm_post_clip&max_points=1000
```

响应类型可按下列契约定义：

```ts
type MetricPoint = {
  step: number;
  value: number;
  timestamp: string | null;
  elapsed_seconds: number | null;
};

type MetricSeries = {
  label: string;
  group: string;
  description: string;
  unit: string;
  count: number;
  sampled: boolean;
  latest: number;
  min: number;
  max: number;
  points: MetricPoint[];
};

type MetricSeriesResponse = {
  attempt: number;
  x_axis: 'step';
  sampling: 'minmax';
  series: Record<string, MetricSeries>;
};
```

`keys` 为逗号分隔的完整指标名，构造 URL 时使用 `URLSearchParams`。`max_points` 默认 1000，允许 4–10000，限制每条曲线的点数。`sampled=true` 表示做过保留极值的降采样，不能假设点间步数相等。不存在、尚未产生或区间内没有有效值的指标不会出现在 `series` 中；完全无数据时为 `{}`。

#### 原始数据增量与异常处理

```http
GET /api/tasks/{id}/metrics?attempt=1&after=0&limit=500
```

返回 `{attempt, metrics, next_cursor}`。下一页把 `after` 设置为上次的 `next_cursor`。游标代表完整日志行位置，不是 step；同一步可能存在训练、验证和总结多条记录，不按 step 去重。`limit` 默认 500，允许 1–10000。省略 `after` 是兼容模式，只返回末尾记录，不能用它构建完整历史图。

缓存按 `(task_id, attempt)` 分开。重试产生新 attempt 时重置游标；从检查点创建的新任务可能从第 4 步等非零步数开始，不人为平移横轴。文件末尾尚未写完的半行会在后续查询中返回。

原始指标为 number 或 null；额外字段 `timestamp` 是字符串、`invalid_metrics` 是字符串数组，原有 `Metric` 的数字字段类型需要允许 null。非有限值被记录为 null 并在 `invalid_metrics` 中点名。曲线接口只包含有效数值，不附带异常标记；如需异常标线或断点，从原始接口读取异常 step。缺失值不能补成 0，不能把 0 当作缺失值。GRPO 的 loss 为 0 本身不能判定训练无效，需结合奖励差异和梯度。

后端不做平滑。前端提供平滑选项时，默认保留原始曲线和原始 tooltip 值。旧任务可能没有新增统计或时间戳，按实际可用指标展示，不要求补算历史梯度。

#### 联调入口与验收任务

- 工作台同源入口：`http://127.0.0.1:18089`；独立 API：`http://127.0.0.1:18088`，文档在 `/docs`。浏览器沿用现有同源 `/api` 客户端及会话，不另写认证逻辑。
- 控制面部署版本：`metrics-20261205-r2`；训练镜像：`metrics-20261205`。接口支持 `/api/runs/{id}/...` 兼容路径，新增前端使用 `/api/tasks`。
- 下列任务由验收普通账号 `demo-20261205` 创建；该账号或管理员可查看。凭据沿用本机已有配置，不写入交接文档。

| 场景 | 任务 ID | 已验证数据 |
| --- | --- | --- |
| 预训练 | `b2713b8a-2683-413f-b13e-bf8cafc96125` | 第 1–6 步，含验证 loss、梯度、参数与显存曲线 |
| 完整恢复 | `32afaf83-948d-40e8-bc78-ba65f711cfbb` | 第 4–6 步，沿用全局步数 |
| 每两步采样 | `789a90c2-85c7-452a-83f2-61aef06332d9` | 第 2、4 步有训练日志 |
| SFT | `0be27cfc-5c76-485b-9341-308c43f5901d` | 第 1–4 步，运行期间已读到指标 |
| GRPO | `c17e28bd-c235-48b2-9a54-8d499579593e` | 第 1–4 步，包含奖励和有效梯度，运行期间已读到指标 |

这些任务已经结束，验证持续更新时需新建任务。后端已通过 31 项测试，实机脚本为 `tests/verify_training_metrics.py`，证据在 `.smoke-results/training-metrics-20261205/verified.json`。复测命令及 `--resume` 用法见 [训练监测接口](training-metrics-api.md#实机验证)。

前端交付验收清单：

- [ ] 损失、梯度范数、学习率等核心曲线可以同时查看，单位与图例正确。
- [ ] 其余新增指标可从分组中选择，GRPO 指标按实际数据动态出现。
- [ ] 训练期间无需手动刷新即可更新，结束后仍可查看完整曲线。
- [ ] 超过 500 条记录的任务能查看早期数据，区间查询和降采样不丢失首尾及峰值。
- [ ] 同一步多条日志、稀疏验证点、恢复后非零起始步数均正确显示。
- [ ] 切任务、切 attempt、短暂断网和会话过期不会混入旧响应或抹掉已有图表。
- [ ] 空数据、null、零值和缺失指标区别处理；历史任务可正常打开。
- [ ] 页面只显示指标与操作所需文案，接口、Cookie、游标等实现说明留在开发文档。

### 工作台首页与集群管理更新

- 新增 `/api/overview` 和管理员专属 `/api/admin/cluster`，前端已接入真实汇总和集群监控。普通用户默认首页，管理员默认集群页。
- 任务发起器已改用分页扁平版本列表，读取 `source_stage`、`source_total_steps`、`can_full_resume`；实验选择器使用 `mode=queue`。不再对前 40 个资产逐个请求版本。
- 登录页删去角色说明、账号开通流程及 Cookie 等实现文案；任务和产物的内部标识按需展开。任务页面默认列出任务。
- 此轮验收时控制面镜像为 `dashboard-20261205`，Web 为 `dashboard-20261205-r2`；当前训练监测后端版本见上节。新增接口与硬件数据的验证见实施进度。

### 上一轮资产接口补齐记录

下列 6 项已在后端源码中实现，原反馈保留在下方供对照。FastAPI TestClient、真实 PostgreSQL 和临时产物目录的 23 项项目测试通过。随后已部署到本机 WSL K3s 的 `traincloud` 命名空间，四类镜像统一使用 `handoff-20261205`，通过真实 HTTP 和 RTX 5070 训练产物验证全部 6 项接口。当前工作台地址为 `http://127.0.0.1:18089/`。前端兼容逻辑未修改，当前前端源码已重新构建部署。详细证据见实施进度。

| 反馈 | 已实现接口或字段 | 前端接入方式 |
| --- | --- | --- |
| 1. 扁平版本查询 | `GET /api/asset-versions?kind=dataset&format=prepared_dataset&limit=100&offset=0` | 直接按输入槽位查询格式，不再逐个请求资产详情。返回 JSON 数组，包含 `asset_name`、`asset_kind`。资产列表新增 `latest_format`。 |
| 2. 恢复所需信息 | 版本列表、版本详情及资产详情的版本对象包含 `source_stage`、`source_total_steps`、`can_full_resume` | 使用 `source_stage` 提交完整恢复。无训练来源时总步数为 `null`；非检查点、缺少原始模型/数据输入或已到训练计划末尾时不可恢复。后端提交复用相同资格判断。 |
| 3. 队列筛选与统计 | `GET /api/experiments?mode=queue`，列表包含 `mode`、`task_count`、`succeeded_count` | 追加任务选择器筛选 `queue`。省略 `mode` 返回队列和历史工作流。支持 `limit`、`offset`，默认 100 条。旧 `/api/pipelines` 列表也获得统计字段。 |
| 4. 下游血缘上下文 | 版本详情的 `consumers[]` 新增 `status`、`experiment_name` | 独立任务的 `experiment_id` 和 `experiment_name` 均为 `null`。 |
| 5. 提升检查点 | `POST /api/asset-versions/{id}/promote`，返回 201 和新版本对象 | `{ "name": "gpt2-sft-v1" }` 创建命名模型资产；`{ "target_asset_id": "UUID" }` 向自己的已有模型资产追加版本；两字段互斥，`{}` 使用默认名称。 |
| 6. 按版本下载 | `GET /api/asset-versions/{id}/download` | 报告返回 JSON 附件；模型/检查点返回 `model-{id}.tar.gz`，包内为 `model/` 下的权重、配置和 Tokenizer，可经 `POST /api/models` 重新导入。 |

版本查询的 `limit` 默认 50、最大 100，`offset` 默认 0。列表按创建时间倒序稳定分页，空页返回 `[]`。`kind` 和 `format` 同时提供时取交集；未知枚举、越界分页参数返回 422。

提升操作只接受 `checkpoint`。新版本 `format=model`，引用原快照路径，不复制大文件，保留来源任务、attempt、step 和输入血缘；`metadata.promoted_from_version_id` 指向原检查点。提升不更改原检查点，新模型版本不可作为完整恢复点，完整恢复仍引用原检查点 ID。已有目标资产的名称不会被提升操作修改。

下载模型包不包含优化器、调度器、随机状态等训练内部文件，平台内完整恢复使用 `resume_checkpoint_id`。下载按请求在临时目录生成压缩包，发送结束后清理。不存在或不可见的版本返回 404，不支持的下载格式返回 422，产物文件缺失或模型包缺少必要文件返回 409。

读权限保持管理员可查看、普通用户限本人。提升源检查点、目标资产、资产重命名和实验追加均要求属于当前账号，管理员不能借此修改他人资产。`can_full_resume` 表示检查点结构及训练计划资格，不替代登录权限、Python 奖励权限和执行时文件可用性检查。

测试位于 `tests/test_asset_handoff.py`，覆盖筛选与分页、恢复资格与实际提交一致、队列统计、下游信息、无复制提升、跨账号写保护、下载内容及重新导入、错误参数和缺失产物。运行方式见 README 的 PostgreSQL 测试说明。测试期间有第三方 Starlette/AnyIO 弃用提示，不影响通过结果。

---

## 历史反馈归档 P1：高频接口缺口（后端已补齐）

### 1. 缺少扁平化的版本查询接口 `GET /api/asset-versions`
- **现状**：[traincloud/asset_api.py](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L39-L50) 中的 `GET /api/assets` 仅返回 `latest_version_id` 和 `version_count`，不返回版本列表或 `format`（如 `raw_dataset` vs `prepared_dataset`、`model` vs `checkpoint` vs `model_config`）。
- **前端影响**：在「发起任务」页（`TaskLauncher.tsx`）填充各输入槽位下拉框时，前端被迫先查 `GET /api/assets?limit=100`，再对每个资产并发调用 `GET /api/assets/{id}`（N+1 请求，且目前前端为避免请求风暴截断了前 40 个资产）。
- **建议改动**：
  - 新增 `GET /api/asset-versions?kind=dataset|model|report&format=prepared_dataset|checkpoint|...&limit=100&offset=0`，直接返回带 `asset_name`、`asset_kind` 的版本列表；
  - 可选同步在 `GET /api/assets` 中补充 `latest_format` 字段，便于列表页直接显示最新版本的类型徽章。

### 2. 检查点版本缺少来源阶段与总步数信息（影响「恢复完整训练状态」校验）
- **现状**：[traincloud/asset_api.py](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L89-L109) 的 `GET /api/asset-versions/{id}` 与 `GET /api/assets/{id}` 中的版本对象仅返回 `source_run_id` 和 `step`，不包含原任务的 `stage` 与计划总步数 `steps`。而 `POST /api/tasks`（`resume_checkpoint_id`）要求前端必须传入与原任务完全一致的 `stage`，且后端会拒绝 `step >= total_steps` 的检查点（[asset_api.py#L228-L232](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L228-L232)）。
- **前端临时方案**：用户选择「恢复完整训练状态」时，前端额外发起一次 `GET /api/tasks/{source_run_id}` 读取 `stage` 和 `config.steps`。
- **建议改动**：在 `asset_version` 查询结果（或 `GET /api/asset-versions/{id}`）中关联 `run` 表，直接附带 `source_stage`、`source_total_steps` 及 `can_full_resume: bool`。

### 3. `GET /api/experiments` 列表缺少 `mode` 与任务统计
- **现状**：[traincloud/database.py](file:///D:/Projects/CloudComputing/traincloud/database.py#L82-L87) 的 `list_pipelines` 仅返回 `id, name, created_at`，未返回 `mode`（`'queue'` vs `'workflow'`）以及任务总数/完成数。
- **前端影响**：
  - 在「发起任务 → 追加到已有实验队列」下拉框中，前端无法过滤掉只读的历史 `workflow` 流水线，用户如果选中 `workflow` 并提交会收到 `404 Writable experiment queue not found`（[asset_api.py#L171-L172](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L171-L172)）。
  - 实验侧边栏无法直接区分队列/流水线类型与整体状态。
- **建议改动**：在 `list_pipelines` 中补充 `mode` 字段（以及可选的 `task_count`、`succeeded_count`），或支持 `GET /api/experiments?mode=queue` 过滤。

---

## 历史反馈归档 P2：血缘与资产管理（后端已补齐）

### 4. `GET /api/asset-versions/{id}` 的 `consumers` 缺少任务状态与实验名称
- **现状**：[traincloud/asset_api.py](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L102-L108) 中 `consumers` 仅返回 `id, stage, experiment_id, slot`。
- **建议改动**：补充 `r.status` 与 `LEFT JOIN pipeline` 获取的 `experiment_name`，使前端血缘图中的下游节点能直接展示运行状态徽章和所属实验名。

### 5. 缺少「将满意检查点登记为独立命名模型版本」接口
- **现状**：目前 `PATCH /api/assets/{id}` 只能重命名整个资产集合（该任务产出的所有检查点都在同一集合下），无法像设计方案中提到的那样将单个满意的 `checkpoint` 版本提升/登记为一个独立的命名模型版本（例如 `gpt2-sft-v1`）。
- **建议改动**：新增 `POST /api/asset-versions/{version_id}/promote`（参数 `{ name?: string, target_asset_id?: UUID }`），在不复制大文件的前提下引用同一快照路径登记为新的 `model` 版本（或提供独立资产创建接口）。

### 6. 缺少按资产版本直接下载模型/评估报告的接口
- **现状**：[traincloud/api.py](file:///D:/Projects/CloudComputing/traincloud/api.py#L297-L308) 的 `/api/tasks/{id}/export` 仅支持已完成的 `evaluate` 任务导出的 `model.tar.gz`，资产详情页中的 `model` / `checkpoint` / `report` 版本无法直接下载。
- **建议改动**：评估需求后可增加 `GET /api/asset-versions/{id}/download`（对 `report` 返回 JSON，对 `model`/`checkpoint` 打包或流式返回可加载压缩包）。

---

## 说明事项（权限边界确认）
- 在 [traincloud/asset_api.py](file:///D:/Projects/CloudComputing/traincloud/asset_api.py#L171-L175) 中，`submit_task` 对 `experiment_id` 和 `output_asset_id` 校验的是 `account.id`（而非 `account.owner_scope`），这意味着管理员可以**查看**历史/其他用户的实验与资产，但不能向非自己归属的队列追加任务或向非自己归属的资产追加版本。这是合理的写保护边界，建议保留并在前端如遇 `404` 时明确提示归属限制。
