# TrainCloud 前后端交接文档

## 任务准入和恢复（2027-01-02）

- 独立任务、批量创建、追加和草稿编辑使用相同校验。422 响应的 `detail` 可能是校验错误数组或业务错误文本，数组的 `loc` 以及文本中的 `tasks[i]` 采用从零开始的序号。批量失败整批回滚。
- `prepare-data` 只接受 `fields`、`trim`、`deduplicate`、`shuffle`、`seed`、`validation_fraction`、`test_fraction`。映射非空，键值都是非空字符串。三个开关必须是布尔值，种子必须是整数。验证、测试比例默认各为 0.1，均须非负且总和小于 1。正比例因样本少而划分为空时，结果页显示 `result.warnings`。
- 新建 GRPO 必填 1 至 8 个 `rewards`。权重缺省为 1，必须是有限数值且至少一个非零。精确匹配的 `target_field` 默认 `target`。Python 奖励只允许开启该功能的管理员使用，提交时检查已上传插件及公开函数名，执行时才加载。完整恢复省略 `config` 和 `inputs`，按原配置校验。
- 版本列表和血缘的 `can_full_resume` 根据输入登记与剩余步数判断。单个版本详情还核对快照文件。失败或取消的训练任务详情通过 `can_retry_resume` 控制恢复按钮。重试优先采用最近一次有快照的执行中步数最大的版本，末步或损坏时返回 409，不自动回退到更早版本。可指定另一个中间检查点新建任务，或用 `resume=false` 重新运行。新建完整恢复请求不满足条件返回 422。

## 训练目标和评测

继续预训练、指令微调表单根据训练 Schema 展示全参数、LoRA、QLoRA 及适配器选项。模型广场区分 `bert` 和 `bert_mlm`。工作台利用 `metadata.objective` 筛选模型与基线，实验草稿从上游架构判断训练目标。执行器加载实际权重时再次核对模型目标。

数据广场可从 `GET /api/examples` 的 `metadata.import_config` 打开可编辑的导入草稿。单任务可直接选用离线版本。评估表单按 `metric` 显示适用选项，详情页读取 `primary_metric`、`higher_is_better`、`sample_only` 和 `metrics.subjects`。插件上传为 `POST /api/evaluation/metrics`，部署开关、参数和报告字段见[训练与评测配置](training-evaluation.md)。

## 个人数据集上传

两个普通用户入口共用 `/api/datasets/uploads`。服务端从会话解析账号，不接受调用方传入租户、存储路径或 Hadoop 用户名。读写须满足现有登录和写请求头规则。个人与公共会话独立，访问其他账号或用途的上传记录返回 404。

1. GET 前缀返回 hdfs 和 uploads。列表只含本人未完成的记录。POST 前缀传 filename、size、fingerprint 和 draft，draft 可传 name 或本人的数据集 collection_id。切片和指纹算法同下方管理员流程。
2. PUT /{uid}/parts/{part}?digest=本片小写摘要，原始二进制，按 4 MiB 递增。GET /{uid} 返回进度，uploaded 表示服务端已确认字节。重新选择文件后核对大小与指纹。DELETE /{uid} 清理该会话，不允许删除已保存版本。
3. POST /{uid}/complete 接受请求后返回 202。轮询 GET /{uid}，merging、verifying 以 verified 显示阶段进度。failed 可重新提交，invalid 需更正文件。saved 时直接使用 result.asset_id 和 result.version_id，重复提交 complete 复用结果。任务 inputs.source 使用 version_id。
4. `GET /api/datasets/uploads` 返回 `hdfs=true` 时统一分片上传。直传请求返回 409。`hdfs=false` 时用 `POST /api/datasets` 直传至共享卷，最大 16 MiB。浏览器计算指纹需要 HTTPS 或 localhost。

## 管理员维护广场

`/admin/gallery` 使用管理端会话和写请求头。GET /api/admin/gallery 返回 items、engines 与 hdfs。每个条目包含 id、kind、name、description、published、version、updated_at 和 payload。

POST /api/admin/gallery 新建时省略 id 和 version，编辑时两个字段都传入。kind 为 architecture 时传 recipe（engine、n_layer、n_embd、n_head、n_positions、vocab_size），dataset 时传 language、category 和首次上传或替换时的 upload_id。只修改条目说明时省略 upload_id。返回 id、version、published。POST /api/admin/gallery/{entry_id}/publication 传 version 和 published。版本变化返回 409，HDFS 写入失败返回 503。

分片接口前缀为 `/api/admin/gallery/uploads`。所有操作要求管理员身份，仅本人能读写会话。管理列表的 uploads 返回本人未保存的上传记录。

1. POST 前缀，传 draft（数据集表单，省略 upload_id）、filename、size 和 fingerprint。单文件 1 字节至 1 TiB，按 4 MiB 切片，最后一片可不足。指纹是所有分片的小写 SHA-256 十六进制字符串依序拼接，再对拼接文本计算 SHA-256 小写十六进制值。
2. GET /{uid} 查看状态。续传先核对大小与指纹。以 uploaded 字节为起点，按顺序 PUT /{uid}/parts/{part}?digest=本片摘要，part 从 0 开始，Content-Type 为 application/octet-stream。相同内容重试安全。请求发送进度和服务端确认量分开显示。
3. POST /{uid}/complete 返回 202，轮询 GET /{uid}。uploading 表示传输中，merging 和 verifying 分别显示合并、回读进度 verified/size。failed 可重试 complete，invalid 需放弃并改正文件。API 重启后可以再次提交 complete，同一会话只允许一个合并进程。
4. ready 时使用 upload_id 保存表单。保存后状态为 saved，重复提交同一上传返回原结果。保存冲突先重新读取条目，并明确核对新版本。DELETE /{uid} 放弃未保存的记录并清理其临时目录，合并中或保存后拒绝删除。

对外目录只列已上架条目。架构条目 id 与底层 engine 分离。模型准备提交 gallery_id、gallery_version、architecture（对应 engine）、shape 及 vocab_size。未带条目引用的自定义配置仍需有对应引擎上架。已提交的任务按保存的配置运行。

## 队列草稿和依赖图

「任务与实验 → 实验队列」展示任务清单与依赖图。独立任务沿用 `POST /api/tasks` 直接调度。创建实验、加入单项任务、批量加入和使用七阶段模板都只保存草稿。队列创建和追加接口见[资产和实验队列 API](../README.md#资产和实验队列-api)。

- 队列详情返回 `owner_id`、`started_at`、`revision`、`max_parallelism` 和 `tasks`。只向本人未启动的队列开放修改和启动。每个草稿的状态为 `draft`，不展示执行次数、监控或日志。每次增删改都递增版本，修改、删除和启动带上最近核对的版本。冲突时刷新后重新核对。
- 每个任务的 `virtual_output` 给出 `task_id`、`format`，成功后填入实际 `version_id`。模型目标可推断时，队列详情还提供 `objective`。以输入槽位的 `task_id` 建立依赖。批量追加还能在同一请求用 `task_index` 连接本批内的任务，索引从零开始。图按 `layer` 布局，箭头依据 `input_tasks`。选项要过滤不兼容的格式、模型目标和会成环的后继。
- 学习率、批大小、梯度累积、权重衰减和种子可组合为参数网格。界面展开笛卡尔积，逐项核算容器与模拟费率，最多一次加入 32 项。单项修改保留上游任务 ID。复制会生成新 ID，默认沿用原有输入与容器。完整恢复只允许调整容器。
- `POST /api/experiments/{id}/start` 返回 202 后任务进入 `waiting`。并发上限为正整数，默认 1。控制器按真实输入是否就绪调度，启动后只保留查看、取消及失败重试等执行操作。不同分支无需等待同层其余任务。失败时仅受影响的分支进入 `blocked`，重试会重新检查其后继。

## 七阶段流水线

工作台「全部七阶段」保留已选的固定版本。增删阶段时显式选择的上游引用跟随原阶段，移除来源后需重新选择。评估基线默认留空。核对表展示提交时使用的数据与模型来源，点击阶段名称可回到对应设置。操作示例见[用两个数据集串联七阶段](../README.md#用两个数据集串联七阶段)。

GRPO 表单默认将 256 个词元分为 224 个提示词元和 32 个生成词元。表单检查部署限制、已知模型的上下文和生成组大小。精确匹配评估使用已有的 `prompt_template` 与 `target_field` 配置。单序列因果训练、GRPO 采样和新产物的分词器均使用 `input_ids` 与 `attention_mask`，避免 GPT-2 将分段编号当作额外的词嵌入。

双机任务按每个节点核对容器资源。任务完成后只有 `distributed.replicas` 的进程编号齐全、节点互异、步数与总步数匹配且权重摘要一致时，详情才显示同步证据。任务配置只代表请求，实际读取方式以结果的 `sample_source` 为准。

未手动选中任务时，实验详情跟随正在执行或提交的任务。交接时显示下一条等待任务，有失败时保留排查入口，全部成功后展示最后一项结果。GRPO 概览优先显示总奖励和奖励标准差，其他原始曲线仍可按组查询。生成样例的 `step` 表示采样时已经完成的更新步数。只有内置精确匹配奖励按 0 和 1 标识是否命中，其他奖励按数值展示。

## 模型广场与数据广场

用户入口为 `/gallery/models` 与 `/gallery/data`，管理员入口加 `/admin` 前缀。登录后 `GET /api/gallery` 返回 architectures、sources、storage。只浏览不登记资产。`POST /api/gallery/{source_id}/use?revision=内容摘要` 返回本人的 asset_id 和原始版本 id。重复选用同一版本复用 ID，旧版本请求返回 409。使用入口会话与标准写请求头。

原始版本传给 prepare-data 的 inputs.source。fields 键为输出列，值为源列。trim、deduplicate、shuffle 默认开启。`prepare-model` 的 `architecture` 可选 `gpt2`、`bert`、`bert_mlm`、`llama` 或 `qwen2`。各架构通过 `shape` 设置 `n_layer`、`n_embd`、`n_head`、`n_positions`。未知选项返回 422。预训练引用 model_config，队列用 `task_id` 引用已有任务，同批提交可用 `task_index`。详见[广场说明](../README.md#模型广场与数据广场)。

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

## 前端样式与资源

登录、个人资料和已登录工作台分别按需加载。模型分支图、训练指标、七阶段队列模板、组件管控也有各自的加载入口。用户打开这些功能时才下载对应脚本。管理端账号和账单页共用表格分块，发起任务时再加载滑块。

[Vite 配置](../web/vite.config.js)按组件入口的静态依赖分组，共用模块由最先使用它的组提供。新增重型组件时，先检查使用它的页面，再调整分组顺序。[生产构建测试](../web/tests/bundles.test.ts)递归检查各页面请求的静态依赖。可在仓库根目录运行 `npm --prefix web test -- tests/bundles.test.ts` 复测。Vite 的 900 kB 阈值按单个压缩混淆后的 JS 文件计算，发布接收程序的 8 MiB 限制按整个 ZIP 文件计算。

登录、工作台、模型与检查点、数据集、评估报告、任务与实验、任务创建与流水线、集群管理和账号管理已接入「晴空珊瑚」配色与直角网格。登录页按最新要求使用浅灰色 SVG 直线网格，白色面板内保留横版标志和表单。窄屏导航与浏览器标签使用独立图标。发布镜像只复制 `web` 目录，更新 [Logo 源文件](brand/) 时需同步 [前端静态文件](../web/public/assets/) 中的两份 SVG。

全站优先使用本地思源黑体简体中文版，缺字时按字符范围加载本站 WOFF2 可变字重分片。分片由 [生成脚本](../web/scripts/subset_fonts.py) 从 Adobe Source Han Sans SC 2.005 制作，按 [OFL](../web/public/assets/SourceHanSans-LICENSE.css) 将修改后的字体内部名称改为 TrainCloud Sans。Vite 构建直接复用分片，独立更新时才需要原始 TTF 和 FontTools。构建产物的字体文件名带内容哈希，Web 容器为其配置一年缓存。

普通构建输出完整的 `web/dist/fonts/`。云端使用 `--mode cloud`，CSS 仍引用同源 `/fonts/<SHA-256>.woff2`，二进制分片由[独立发布流程](../deploy/ci/README.md#独立字体发布)按需补齐。更新分片时保留 `unicode-range` 和 `font-display: swap`，用 `npm --prefix web test -- tests/fonts.test.ts` 检查两种构建的地址、分片和字符范围。

本地 Chrome 使用生产构建及模拟接口复测，登录页冷启动请求 7 个字体分片，共 359,420 字节，空工作台冷启动请求 4 个分片，共 159,992 字节。两页的字体请求在本轮分包前后保持一致。用户已安装字体、页面文案、账号名和资产名称都会影响实际用量。此前另测过字体响应延迟 2.4 秒及返回 503 的情况，系统回退字体均能显示文字。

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

右上角「个人资料」对应 `/profile` 或 `/admin/profile`。更新用户名后同步账号菜单。更换邮箱时验证当前密码，确认新邮箱或改密后重新登录。接口、邮件服务和管理员开通见 [账户与登录 API](../README.md#账户与登录-api)。

网页 API 从登录到退出始终携带 `X-TrainCloud-Portal: user` 或 `X-TrainCloud-Portal: admin`。两个入口分别使用 `traincloud_user_session` 和 `traincloud_admin_session`，只在同一入口的标签页间广播会话变化。当前入口没有有效会话时返回 401。正确凭据用在错误入口时登录返回 403，已有会话保持不变。脚本和 Apifox 也要指定入口，缺少入口返回 422。

浏览器直接下载资产和导出模型时，链接携带 `?portal=user` 或 `?portal=admin`。查询参数与请求头冲突时返回 400。服务端始终校验所选会话的角色和资源访问权限。

在 Apifox 的 **CloudComputing → main → 接口管理 → TrainCloud** 中按业务目录查找接口。先用「登录与会话」核对账号和角色，再请求 `GET /api/overview` 和 `GET /api/tasks`。环境选择、请求头和 Cookie 设置见 [Apifox 使用与同步指南](apifox.md)。

联调时记录 Git 提交、环境、请求方法与路径、预期状态和脱敏后的实际响应。部分接口尚未定义完整响应结构，遇到空 Schema 时结合后端实现和真实响应核对字段。修改接口时一并更新 [OpenAPI 文件](../reference/TrainCloud.openapi.json)、前端调用与类型，以及本文对应小节。

## 任务容器配置

工作台用 Ant Design 的滑动条配合精确数字输入，分段单选和开关按阶段 Schema 展示。双机、HDFS 等选项只在部署返回对应字段时出现。验证策略选「自动」时省略 `eval_strategy`，让执行器根据验证集决定。高级 JSON 与可视化表单共用任务参数。

单任务和流水线共用一次 `GET /api/billing?limit=1` 查询，取当前账号的 `policy.rates`，页面前台每分钟刷新。费率预览按最终提交的整数 MiB、CPU 核数、阶段 GPU 额度及节点数计算，切换配置在浏览器内重新计算。读取失败可以重试，不用默认单价或零代替。手动调整后另列推荐配置费率。提交体只含资源和任务参数，服务端按准入时的费率独立结算。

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

三项必须同时填写且为正整数。禁止额外字段或在 `config` 内嵌套资源。格式无效、阶段未开放或已知没有单台节点可同时满足三项时返回 422。省略 `resources` 时按阶段默认资源填充。解析后的资源保存在 `run.resources`（含 `cpu_cores`、`memory_mib`、`disk_mib`、`gpu_resource`），重试沿用已保存的资源，新建断点续训任务可另选资源。

[推荐逻辑](../web/src/shared/domain/resources.ts) 在浏览器内计算。数据处理参考上传大小或样本行数。模型准备按 GPT-2 配置估算参数量。训练和评估参考已登记的参数量、模型包大小、批量、序列长度和加载进程数，GRPO 还考虑生成条数和长度。多阶段实验可沿用上游模型配置估算，断点续训读取原任务配置。缺失信息时采用阶段初值并说明依据。模型参数、激活值和数据处理的内存开销均为经验估算，不能保证任务不会超出内存或显存。临时磁盘不包含共享产物。详见 [README](../README.md#容器配置)。

## 资产与任务接口

- `GET /api/asset-versions` 按创建时间倒序分页。`limit` 默认 50，最大 100，`offset` 默认 0。`kind`、`format` 与 `asset_id` 同时提供时取交集。详情返回 `producer_inputs`、`consumers` 和来源信息。
- `GET /api/tasks/{id}` 返回 `inputs`、`input_tasks`、`virtual_output`、`outputs` 与提交时确定的 `resources`。通过 `GET /api/tasks/{id}/metrics` 按 `next_cursor` 向后分页，默认从头开始。曲线和异常诊断见[训练监测接口](training-metrics-api.md)。
- `POST /api/tasks/{id}/retry?resume=true` 只认同一任务已登记的检查点。没有可用版本时返回 409。选择从头重试传 `resume=false`。从另一任务分叉时，先核对 `source_stage`、`source_total_steps` 和 `can_full_resume`，再以 `resume_checkpoint_id` 创建对应阶段的任务。
- `POST /api/asset-versions/{id}/promote` 接收 `name` 或本人模型资产的 `target_asset_id`。新模型版本引用同一快照并记录 `metadata.promoted_from_version_id`。恢复训练状态仍然引用检查点 ID。
- `GET /api/asset-versions/{id}/download` 提供模型包或评估报告。模型包仅含权重、配置和 Tokenizer。不存在或不可见时返回 404，格式不支持时返回 422，产物缺失时返回 409。管理员可跨账号查看，重命名、提升和追加实验任务均要求所有权。

## 模型分支图

`GET /api/model-lineage` 返回可见的模型系列以及所选系列的节点。传入 `version_id` 定位所在系列。数据来自产物登记时写入的 `metadata.input_versions`。以 `parent_id` 连线，`relation` 表示初始化、权重继承、完整恢复、训练步骤、完成或命名提升。跨次重试各自记录恢复版本。界面分别展示阶段、继承方式和训练方法。来源不明时单独展示，禁止按同名、相同步数或所属集合推测父节点。

导入与训练参数见 [Hugging Face 接口](huggingface-training-api.md)，评测目标和指标见[训练与评测配置](training-evaluation.md)。
