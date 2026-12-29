# TrainCloud 技术架构

**云端 CPU 集群 · 2026-12-27 · 应用版本 `573da03`**　[分技术阅读](#技术目录) · [PDF 合订本](../../output/pdf/TrainCloud-Architecture.pdf) · [16∶9 横版图册](../../output/pdf/TrainCloud-Figures.pdf) · [可编辑图集](TrainCloud.drawio)

四张总图依次说明平台提供什么能力、业务对象如何关联、服务如何协作，以及实例实际落在哪台机器上。正文按部署和执行机制拆为 29 篇专题，共 72 张图。图中蓝色表示服务与计算，绿色表示数据与发布，黄色表示约束或等待，红色标出失败和限制。

## 00.1　功能架构

TrainCloud 把模型训练拆成可独立提交的七个阶段。用户决定模型、数据、训练参数、奖励和评价目标。平台管理版本、调度计算、记录用量，并交付能重新加载的模型包。

![功能架构](figures/00-1-overview.svg)

**从用户任务看平台。** 选择已有模型和处理好的问答集，可以直接发起指令微调。要比较微调前后的表现，只需在评估任务里分别绑定基线与新模型。选择随机架构时，先构建分词器和结构配置，再在预训练进程中初始化权重。两种做法共用任务、资产和计费机制。

| 用户的决定 | 平台执行的工作 | 完成后可核对 |
| --- | --- | --- |
| 选择原始记录、字段和划分 | 清洗、去重、分集、检查有效样本 | 版本、数量与来源摘要 |
| 选择起点、算法、资源 | 校验配置、预留配额、创建作业 | 实际参数、曲线、快照和账单 |
| 选择基线与测试标准 | 在评估作业内重载和比较 | 报告、可下载模型与来源链 |

图中阶段按能力排列。实验可以复用已登记的中间结果，单独的 Hub 导入也可为多个实验供给输入。交付到模型包为止，线上推理服务不在当前范围内。

## 00.2　概念架构

一个账号对应一个个人租户。任务描述一次阶段操作，执行次数（attempt）区分重试，资产版本标识不可变的输入或输出。实验只规定排队次序，数据依赖由具体输入槽位表达。

![概念架构](figures/00-2-overview.svg)

**同一个失败如何影响后续任务。** 实验中 A 先训练，B 以 A 为模型来源，C 使用早已发布的独立模型。A 失败且没有发布目标输出时，B 受阻。轮到 C 时它仍可执行。另一实验可以同时读取 C 使用的同一版本。

**三种操作留下不同记录。** 重试保留任务 ID 并增加 attempt，产生新账单。用检查点分叉会创建新任务，完整恢复继承优化器等状态，只用权重则重新起步。把快照提升为命名模型时，新增版本仍指向原快照，训练次数不增加。

**如何读图。** 实线表示业务关联，虚线表示先引用上游任务、待产物就绪后再绑定版本。一个独立任务可以没有实验。一个输入槽位最终锁定一个版本，同一版本可以服务多个任务。

## 00.3　逻辑架构

浏览器只通过同源网关访问平台。API 保存请求，独立控制器根据数据库和 Kubernetes 两侧的状态推进任务。工作进程通过文件交换训练请求、指标和结果。事件流为页面增加实时分析。

![逻辑架构](figures/00-3-overview.svg)

**控制与计算。** API 接受提交后即可返回任务 ID。控制器按队列和租户约束生成作业，Kueue 决定何时准入，调度器选择主机。前向、反向、采样与奖励计算留在工作进程。控制器读取结果清单，登记版本并完成结算。

**文件与事件。** API 和控制器在主节点挂载产物卷，工作 Pod 经网络文件系统（NFS）访问同一目录。HDFS 承载部分源数据、可选训练分集和流计算状态。控制器采集文件增量，连同任务状态写入 PostgreSQL 发件箱。投递器向 Kafka 发送事件，Flink 分析后写回数据库。

页面经 API 订阅已处理的事件。Redis 只加速可重建的读取。若事件链路暂时落后，历史曲线和日志仍可从文件读取，任务状态和最终账单由原有事务维护。

## 00.4　三节点部署全景

三台固定云服务器运行同一个 K3s 集群。下图逐台列出 5 个命名空间的 20 个常驻 Pod。统计时 20 个均已就绪，队列没有在等或已准入的工作负载。浅色行按用途对齐，空位表示本机未部署该类实例。

![三节点部署全景](figures/00-4-overview.svg)

**计数方法。** traincloud 有 4 个 Pod，Kueue 有 1 个，HDFS 有 10 个，Redis 有 3 个，事件流有 2 个。合计主节点 9 个、worker-01 上 4 个、worker-02 上 7 个。每个 NameNode 与 ZKFC 同 Pod，每个 Redis 与 Sentinel 同 Pod，live 含 3 个容器。合计 27 个常驻业务及支撑容器，排除初始化容器、K3s 系统组件和按需任务。

**核对依据。** 北京时间 16:32 至 16:33 只读核对节点、Pod 落点、卷、配置开关、队列配额和应用修订号，另查 HDFS 角色、Redis 复制状态、Kafka 分区及 Flink 作业。网页、API、控制器均为 `573da03`，各一份就绪。主备角色可能切换，不能把图中的序号写死在客户端。

主节点同时承载入口、控制面、数据库与共享目录。工作节点 02 同时承载流处理和训练。HDFS 与 Redis 的冗余只覆盖各自的服务。

## 技术目录

每篇可独立阅读。点击下表图号可打开单张 SVG，编号与 Draw.io 页签一致。每篇末尾的核对依据指向本仓库文件，PDF 中的同名链接固定到 `573da03`。部署数量按上述核对时刻记录，配置值来自项目清单与代码。带有“示意”的例子用于解释机制，历史验收数据另标明环境。

| 分组 | 技术专题 | 重点问题 | 原图 |
| --- | --- | --- | --- |
| 集群与调度 | [01 Kubernetes 与 K3s](01-kubernetes.md) | 三台固定主机怎样运行常驻服务与临时计算 | [01.1](figures/01-1-kubernetes.svg "K3s 的主机与工作负载")　[01.2](figures/01-2-kubernetes.svg "一个 Job 对应几份计算")　[01.3](figures/01-3-kubernetes.svg "五个命名空间之间的访问关系")　[01.4](figures/01-4-kubernetes.svg "丢失一台主机会影响哪些服务") |
| 集群与调度 | [02 任务控制器与实验队列](02-controller.md) | 从提交事务到 Job 终态，定位等待、取消和重试 | [02.1](figures/02-1-controller.svg "实验队列与版本依赖")　[02.2](figures/02-2-controller.svg "协调循环与结果提交")　[02.3](figures/02-3-controller.svg "取消、失败与重试后的状态去向") |
| 集群与调度 | [03 Kueue 与资源准入](03-kueue.md) | 区分实验排队、租户预留、集群额度和节点放置 | [03.1](figures/03-1-kueue.svg "四层约束如何分工")　[03.2](figures/03-2-kueue.svg "双机请求如何装入队列")　[03.3](figures/03-3-kueue.svg "后到的任务在什么条件下能先获准") |
| 访问与应用 | [04 Nginx、TLS 与同源网关](04-nginx.md) | 浏览器怎样访问页面、API、模型上传和事件流 | [04.1](figures/04-1-nginx.svg "主节点的 HTTPS 入口")　[04.2](figures/04-2-nginx.svg "网关按请求类型分流")　[04.3](figures/04-3-nginx.svg "两套证书怎样共用一个站点") |
| 访问与应用 | [05 React、TypeScript 与工作台](05-react.md) | 双入口、查询状态和可追溯的模型分支图 | [05.1](figures/05-1-react.svg "页面、会话与服务器状态")　[05.2](figures/05-2-react.svg "模型分支图如何表达继承") |
| 访问与应用 | [06 FastAPI、Pydantic 与账号校验](06-fastapi.md) | 从注册挑战到任务归属和请求的原子校验 | [06.1](figures/06-1-fastapi.svg "注册与会话的两条边界")　[06.2](figures/06-2-fastapi.svg "请求在哪一层被拒绝") |
| 状态与存储 | [07 PostgreSQL 与按次计费](07-postgresql.md) | 持久状态、资产关系、资源预留与结算 | [07.1](figures/07-1-postgresql.svg "训练记录的关联键")　[07.2](figures/07-2-postgresql.svg "预留、容器区间与最终账单") |
| 状态与存储 | [08 NFS、PVC 与产物发布](08-nfs.md) | 同一份文件如何被控制面和两台工作机安全复用 | [08.1](figures/08-1-nfs.svg "本地卷与跨节点挂载")　[08.2](figures/08-2-nfs.svg "何时可以引用一个检查点") |
| 状态与存储 | [09 Hadoop HDFS 分布式存储](09-hdfs.md) | 副本、目录归属与双机训练的数据读取 | [09.1](figures/09-1-hdfs.svg "HDFS 的十个常驻 Pod")　[09.2](figures/09-2-hdfs.svg "按数据用途选择存储")　[09.3](figures/09-3-hdfs.svg "双机读取同一版本的两个分集") |
| 状态与存储 | [10 ZooKeeper、ZKFC 与 QJM](10-zookeeper.md) | 名称服务如何选主、同步日志和限制旧主写入 | [10.1](figures/10-1-zookeeper.svg "选主与日志提交分属两组多数派")　[10.2](figures/10-2-zookeeper.svg "一次真实的 NameNode 接管") |
| 状态与存储 | [11 WebHDFS 与分片上传](11-webhdfs.md) | 私有原件、公共语料和可恢复的上传会话 | [11.1](figures/11-1-webhdfs.svg "元数据请求与文件字节分路")　[11.2](figures/11-2-webhdfs.svg "从分片到两类正式版本") |
| 缓存与实时计算 | [12 Redis 与 Sentinel](12-redis.md) | 主从复制、自动切换、缓存键和故障回源 | [12.1](figures/12-1-redis.svg "三组缓存实例怎样分布")　[12.2](figures/12-2-redis.svg "哪些命中可以直接使用")　[12.3](figures/12-3-redis.svg "主实例切换和应用回源") |
| 缓存与实时计算 | [13 Kafka 与事务发件箱](13-kafka.md) | 三分区如何保持一次执行内有序，并容忍重复投递 | [13.1](figures/13-1-kafka.svg "消息拓扑与分区边界")　[13.2](figures/13-2-kafka.svg "训练事件如何随数据库事务提交")　[13.3](figures/13-3-kafka.svg "重复投递为何只产生一条结果") |
| 缓存与实时计算 | [14 Flink 事件时间计算](14-flink.md) | 滚动诊断、费用预估、检查点和重放边界 | [14.1](figures/14-1-flink.svg "单 JVM 作业与两个持久化出口")　[14.2](figures/14-2-flink.svg "乱序指标怎样进入 30 秒窗口")　[14.3](figures/14-3-flink.svg "不同中断如何确定恢复起点") |
| 缓存与实时计算 | [15 SSE、训练指标与历史回放](15-sse.md) | 事件游标、曲线降采样、会话复查和断线补读 | [15.1](figures/15-1-sse.svg "SSE 只发送已处理的有序前缀")　[15.2](figures/15-2-sse.svg "同一步的实时点与历史曲线") |
| 模型训练与交付 | [16 JSONL、Parquet 与 SQLite 数据准备](16-datasets.md) | 原始记录怎样变成可追溯的三个分集 | [16.1](figures/16-1-datasets.svg "原件按版本进入数据准备作业")　[16.2](figures/16-2-datasets.svg "去重索引与划分如何配合") |
| 模型训练与交付 | [17 Hugging Face Hub、Datasets 与 Tokenizers](17-huggingface.md) | 固定公开仓库的内容版本，或从数据构建分词器 | [17.1](figures/17-1-huggingface.svg "导入任务与离线训练的边界")　[17.2](figures/17-2-huggingface.svg "随机初始化前生成的三份产物")　[17.3](figures/17-3-huggingface.svg "三种模型来源怎样进入训练") |
| 模型训练与交付 | [18 PyTorch、Transformers 与指令微调](18-pytorch.md) | 三类语言建模任务的输入、标签、优化与检查点 | [18.1](figures/18-1-pytorch.svg "训练进程内的参数与更新路径")　[18.2](figures/18-2-pytorch.svg "同一段序列怎样产生不同标签") |
| 模型训练与交付 | [19 PyTorch DDP 与 Gloo](19-ddp.md) | 双机进程会合、梯度同步及完整恢复 | [19.1](figures/19-1-ddp.svg "一个训练任务如何用两台主机")　[19.2](figures/19-2-ddp.svg "完整恢复需要两份随机状态") |
| 模型训练与交付 | [20 TRL 与 GRPO 强化学习对齐](20-grpo.md) | 从组内生成、奖励校验到有效更新证据 | [20.1](figures/20-1-grpo.svg "同一个 Job 内的生成与策略更新")　[20.2](figures/20-2-grpo.svg "怎样区分生成、打分与更新") |
| 模型训练与交付 | [21 模型评估、导出与重载](21-evaluation.md) | 区分指标、导出包和恢复点，串联一条云端实测 | [21.1](figures/21-1-evaluation.svg "一个评估作业如何比较两个模型")　[21.2](figures/21-2-evaluation.svg "一条云端七阶段实验的证据") |
| 管控与发布 | [22 Kubernetes RBAC 与组件管控](22-operations.md) | 从只读监测到六类受限维护，分辨操作是否生效 | [22.1](figures/22-1-operations.svg "只读清单与受限操作分路")　[22.2](figures/22-2-operations.svg "操作的前置条件与生效范围") |
| 管控与发布 | [23 Kustomize、OCI 镜像与部署差异](23-kustomize.md) | 哪些配置可以共用，哪些必须在目标集群单独提供 | [23.1](figures/23-1-kustomize.svg "一套资源基础与四个部署入口")　[23.2](figures/23-2-kustomize.svg "运行时、代码与持久数据的生命周期") |
| 管控与发布 | [24 GitHub Actions 与应用发布](24-release.md) | 四项检查、提交身份、发布边界与回滚 | [24.1](figures/24-1-release.svg "哪些提交可以进入云端")　[24.2](figures/24-2-release.svg "主节点按提交版本切换应用") |
| 管控与发布 | [25 OpenAPI 与 Apifox 接口协作](25-openapi.md) | 仓库契约、接口回归和云端应用版本的关系 | [25.1](figures/25-1-openapi.svg "仓库中的接口契约覆盖哪些业务")　[25.2](figures/25-2-openapi.svg "同一提交的两条独立交付路径") |
| 本机参考环境 | [26 WSL2、CUDA 与 GPU 时间切片](26-gpu.md) | 一张物理 GPU 如何接纳两个独立的训练 Job | [26.1](figures/26-1-gpu.svg "一张卡、两个额度与独立进程")　[26.2](figures/26-2-gpu.svg "双作业推进与第三个作业接续") |
| 本机参考环境 | [27 MLflow 实验归档](27-mlflow.md) | 可选的跟踪服务保存什么，归档失败如何呈现 | [27.1](figures/27-1-mlflow.svg "可选跟踪服务的存储边界")　[27.2](figures/27-2-mlflow.svg "归档成功与归档失败如何区分") |
| 观测与验收 | [28 Kubernetes Metrics API 与集群视图](28-metrics.md) | 区分可分配容量、实际用量、调度请求和硬件采样 | [28.1](figures/28-1-metrics.svg "集群面板从哪里取得数据")　[28.2](figures/28-2-metrics.svg "容量、请求与实测值如何对照") |
| 观测与验收 | [29 unittest、Vitest 与集成验收](29-verification.md) | 怎样分别验证网页、接口、训练进程和实机调度 | [29.1](figures/29-1-verification.svg "一次提交会经过哪些隔离环境")　[29.2](figures/29-2-verification.svg "同一类结论需要哪组实测") |

## 按问题查阅

- 提交后为何一直等待？　[02 任务控制器与实验队列](02-controller.md) → [03 Kueue 与资源准入](03-kueue.md) → [01 Kubernetes 与 K3s](01-kubernetes.md)
- 训练数据到底放在哪？　[11 WebHDFS 与分片上传](11-webhdfs.md) → [09 Hadoop HDFS 分布式存储](09-hdfs.md) → [08 NFS、PVC 与产物发布](08-nfs.md)
- 曲线不更新时从哪里查？　[15 SSE、训练指标与历史回放](15-sse.md) → [12 Redis 与 Sentinel](12-redis.md) → [14 Flink 事件时间计算](14-flink.md) → [13 Kafka 与事务发件箱](13-kafka.md)
- 如何查清一次双机训练的费用？　[19 PyTorch DDP 与 Gloo](19-ddp.md) → [07 PostgreSQL 与按次计费](07-postgresql.md) → [14 Flink 事件时间计算](14-flink.md)
- 如何证明训练有效且可以交付？　[18 PyTorch、Transformers 与指令微调](18-pytorch.md) → [20 TRL 与 GRPO 强化学习对齐](20-grpo.md) → [21 模型评估、导出与重载](21-evaluation.md)

## 核对依据

[实施方案](../implementation-plan.md) · [运维交接](../cloud-operations.md) · [实施进度](../implementation-progress.md)
