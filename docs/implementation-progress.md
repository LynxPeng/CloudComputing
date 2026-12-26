# 实施进度

## 模型广场与数据广场（2026-12-26）

本机验证三个架构从随机权重执行预训练、参数量、模型重载及权重变化。另验证公共数据登记幂等、用户隔离、字段处理、分集和前端原子实验请求。HDFS 的本机单元测试使用替身，云端读取应以任务结果与 HDFS 文件为准。

## 组件管控（2026-12-26）

[管理端](../deploy/ops/README.md)接入六个组件的状态、实例、受限操作与操作记录。本机 111 项后端测试、41 项前端测试通过，接口验收覆盖 53 个 HTTP 操作。云端已核对独立执行器采样与 Flink 手动检查点，未在生产执行主备切换或暂停业务。

## Redis 与 Sentinel（2026-12-26）

共享热点数据和拒绝标记接入[Redis](../deploy/redis/README.md)。本机 PostgreSQL 回归共 109 项通过，51 个 HTTP 操作覆盖成功。云端验证了一主两副本跨节点分布、自动切主、旧主回归、AOF 和 RDB 状态、缓存共享与过期、受限账号权限以及 Sentinel 不可达时回源。演练覆盖实例故障，未模拟整机或整区丢失。

## 训练事件流 S1～S5（2026-12-26）

已接入事务发件箱、Kafka、Flink、SSE、训练告警和预估积分。[运维步骤](../deploy/stream/README.md)及[事件协议](training-metrics-api.md)分别说明部署和接口。云端独立组件实测 3 分区可用，HDFS 双副本检查点提交成功。隔离合成样例以第 1、3、2 步顺序到达，窗口均值为 2，五类告警均触发，过期记录标记 late。删除一条合成结果后重建 Flink Pod，重放补齐该条，其余结果保持单份。

应用 8a753c2 配合修正后的独立流处理组件，在两个 CPU 节点上读取 HDFS 数据完成真实训练。首次验收发现 relay 和账号锁冲突，以及 Java 8 解析带时区偏移时间戳失败，已改用独立锁空间与 OffsetDateTime，容器内规则测试及锁检查通过。新租户复测结果如下。

| 任务 | SSE 事件 | 指标记录 | 等效秒数 | 模拟积分 |
| --- | ---: | ---: | ---: | ---: |
| 完整 6 步 | 40 | 7 | 21 | 1.417500 |
| 从检查点 3 恢复至第 6 步 | 38 | 4 | 19 | 1.282500 |

78 条事件均已处理，发件箱入库到结果写入平均 246 毫秒、最大 488 毫秒，使用数据库同源时钟。两次首条后断开并续读，ID 与分页回放一致，指标和日志与原接口一致。两笔最终费用与账单和独立计算一致。两次导出的最终权重摘要相同。浏览器查看实时预估、窗口损失、结算与日志，未登录和跨租户分别返回 401 和 404。以上为小规模功能验收。

## HDFS 主备自动切换（2026-12-26）

原 NameNode 保存命名空间、冷备后初始化 QJM。迁移前的校验文件仍有两份活副本，SHA-256 未变。07:08:21.795 UTC 停止 nn-0 的 NameNode JVM，07:08:23.583 首次探测到 nn-1 Active。独立工作 Pod 在切换中读回既有数据，07:08:24.313 校验成功，随后在新主写入并回读另一份数据。原进程由 Kubernetes 重启为 Standby。fsck 显示三个块均有双副本。时长仅为本次探测结果，未模拟网络分区或主机断电。

## Kueue、双机训练与 HDFS（2026-12-26）

云端 K3s 的 4 核队列先后接纳两个各请求 3 核的探测 Job。首个完成 1 秒后第二个启动。真实双机继续预训练在 worker-01、worker-02 各启动一个 Gloo 进程。使用相同的 Nano GPT 和 Tiny Shakespeare，先用共享卷，再从 HDFS 训练 6 步，两次都得到相同参数摘要 `00d41e9b…23f32960`。两次 Job 分别耗时 25、28 秒，包含容器启动。第 3 步发布的快照含两份 RNG、优化器和调度器。两个进程分别校验训练集 1,064,872 字节及验证集 59,329 字节，HDFS fsck 报告两个块各有两份活副本。当前验证范围为 CPU 继续预训练，未测 GPU 多机和 HDFS 故障切换。

完整范围与阶段验收见 [实施方案](implementation-plan.md)。本页保留实测结果与后续入口。

## 个人租户与训练计费（2026-12-26）

- 复用账号 UUID 管理租户。登录和会话查询校验账号状态，停用时清除全部会话。管理员统一调整并发配额和模拟单价。任务预留、释放、计费和设置变更记录保存在 PostgreSQL。用户入口为 `/billing`，管理入口为 `/admin/billing`。
- 本机项目环境连接隔离的 PostgreSQL 16，测试同时申请最后一个名额、租户间独立准入、会话撤销、跨租户访问、费率快照、重试、取消和任务丢失。接口回归覆盖 50 个操作，104 个请求和 166 条断言通过。前端 38 项测试通过。
- WSL K3s 使用临时命名空间、Linux 文件系统上的独立 PVC 和本地 CPU 镜像。项目控制器通过测试用 kubectl 适配器访问真实集群。上传 20 条合成文本，完成数据准备，用官方 nano-gpt 和该数据集继续预训练 2 步。连续两次验证均记录数据准备 0 秒（Kubernetes 起止时间同秒）、训练 6 秒。训练申请 1 核、1792 MiB 内存、4096 MiB 临时磁盘，结算 0.202500 模拟积分，任务结束后预留资源全部归零。
- 初次使用 Windows 挂载盘时，复制检查点文件属性报 `Operation not permitted`。改用 Linux 文件系统后，Windows 测试控制器与工作容器不同 UID，首次读取结果报 `Permission denied`。测试适配器在创建工作负载前和完成后调整临时执行目录归属，两次复测通过。部署时应使用兼容的控制面和工作容器 UID。未在云端 NFS 或 GPU 工作负载上复测本次变更。

## 自定义容器资源（2026-12-21）

- 「发起任务」支持输入整核 CPU、内存和临时磁盘。工作台根据阶段、资产和任务参数给出文字建议，保留手动输入。预计用量超过单节点容量时提示缩小任务规模。旧任务和使用原档位的客户端继续兼容。详见[容器配置](../README.md#容器配置)。
- Windows 项目环境与临时 PostgreSQL 通过 77 项后端测试。本地 Apifox 回归通过 106 个请求和 171 条断言，全部 56 个操作均有成功响应。前端 18 项测试和生产构建通过。Chrome 使用模拟节点容量连接隔离的 FastAPI 和 PostgreSQL，验证小数 CPU 拦截、手动值保留、恢复推荐、流水线逐阶段配置、队列续训与移动端导入。
- WSL K3s 对 CPU、GPU 两种部署的七个训练步骤和两个导入阶段完成 18 份 Job 的服务端 dry-run，核对 2 核 CPU、3.5 GiB 内存与 5 GiB 临时磁盘的请求及上限。未运行实际训练或测量资源峰值，尚未发布到云端服务器。

## 任务容器配置（2026-12-20）

- 工作台支持按阶段选择[容器配置](../README.md#容器配置)。任务提交时保存资源快照，任务详情展示请求与上限。通过模拟 Kubernetes API 验证控制器首次创建和重试时使用相同规格。
- Windows 项目环境配合临时 PostgreSQL 16 通过 75 项后端测试。本地 Apifox 回归通过 103 个请求和 166 条断言，全部 55 个操作均有成功响应。前端 13 项测试与生产构建通过。Chrome 连接隔离的 FastAPI 和 PostgreSQL，验证阶段切换、混合规格流水线、队列续训、移动端导入和任务详情。
- WSL K3s 对 CPU 和 GPU 两种部署、七个训练步骤及两个导入阶段、三个档位共 54 份 Job 清单完成服务端 dry-run，逐项核对请求量和上限。此次未启动实际训练，未发布至云端服务器。

## 固定 CPU 计算节点

- [CPU 部署清单](../deploy/overlays/cpu-demo/README.md) 使用固定工作节点和原生 Job 调度。发布包仅更新 API、任务控制器和网页，工作 Pod 继续使用对应版本的代码。
- 本机项目环境配合临时 PostgreSQL 17.7 通过 50 项后端测试，前端 4 项测试与生产构建通过。WSL K3s 对 CPU、GPU 部署清单及按 CPU 清单生成的七阶段与两个导入 Job 完成服务端 dry-run。排队原因回传和发布回滚使用模拟测试。
- 云端服务器组成的三节点 K3s 集群已验证公网 HTTPS、角色权限、应用发布、两个计算节点的 CPU 依赖和 NFS 读写。控制器提交的数据准备任务已在计算节点完成并登记产物。未执行模型训练。当前环境、验证证据和待确认项见[云端服务器运维交接](cloud-operations.md)。

## 前端交接接口补齐（2026-12-05）

- 完成扁平版本筛选与分页、版本来源阶段及恢复资格、队列类型过滤及任务统计、下游任务状态及实验名、检查点提升为命名模型、按版本下载模型或报告。提升复用原快照并保留血缘，管理员跨账号访问维持只读资产边界。
- 使用项目 `.conda` 环境、独立 PostgreSQL 17.7 测试容器与临时文件目录执行全部 23 项测试，通过；新增 6 项接口集成测试。先验证缺少接口和字段导致失败，再实现并回归。模型包内容及通过现有上传接口重新导入均已验证，未进行本轮 GPU 训练。`git diff --check` 与 Python 编译检查通过。第三方 Starlette/AnyIO 存在弃用提示。
- 随后按用户要求部署到 WSL Ubuntu 的 K3s 主环境 `traincloud`。API、控制器、Web、PostgreSQL 和 MLflow 均 Ready；控制面、Web、数据执行器和 GPU 执行器使用 `handoff-20261205` 镜像。前端源码通过 TypeScript 检查和 Vite 构建，已在浏览器打开登录页。
- `tests/verify_handoff_api.py` 经工作台同源 HTTP 入口验证全部 6 项接口。实验 `498ebbfc-c6c3-41a2-acdd-65b38ed238f2` 运行数据准备、模型准备、6 步 GPU 预训练及重导入模型评估。模型含 24,416 个参数，训练结果记录设备为 RTX 5070；第 3 步检查点成功完整恢复，首个更新为第 4 步。命名模型提升及追加版本成功，下载重导入后的评估产生 23 个评分 Token、困惑度 `289.18995046008416`。本轮未重复双任务并发或七阶段全流程验收。
- 验收输出位于 `.smoke-results/handoff-deployment-20261205/http-verification.log`，普通用户与管理员登录及权限边界结果位于同目录的 `access-verification.json`。工作台与 API 文档入口分别为 `http://127.0.0.1:18089/` 和 `http://127.0.0.1:18088/docs`。启动脚本为 `deploy/local/start-project.ps1`，重复执行不会重复创建端口转发服务。部署初期曾出现 Pod sandbox 重建及暂时 DNS 不可用，服务恢复后实机测试通过，测试期间重启计数保持不变。

源码与部署配置位于 [GitHub 公开仓库](https://github.com/LynxPeng/CloudComputing)，默认分支为 `main`。[首个提交](https://github.com/LynxPeng/CloudComputing/commit/6787ae4d8a84af881188cf4f10d5c19986a8613a)

## Apifox 接入核验（2026-12-20）

[提交 e3a3ad1](https://github.com/LynxPeng/CloudComputing/commit/e3a3ad1544c4a4c7c21220556034aece9701857b) 将 OpenAPI 文件合入 `main`。新 Apifox 项目 CloudComputing（`9165743`）仅跟踪 `main`（`8992346`），主分支标记正确，GitHub 推送 Webhook 已启用。默认查询和指定 `--branch main` 返回相同的接口 ID。46 个接口的方法和路径、13 个模型名称均与该提交一致。同步日志报告 6 篇 Markdown 导入失败，但按文档 ID 回读的 6 篇正文均与该提交一致。核对步骤见 [Apifox 使用与同步指南](apifox.md)。

已配置 WSL 本地部署、手动转发 API 和云端服务器三个环境。云端服务器的 `GET /api/auth/me` 在未登录时返回预期的 401。本次核验未启动本地端口转发，也未使用真实账号登录 TrainCloud。

## 首版验收与复测

下文引用的 `.smoke-results/` 为执行机本地证据目录。新工作区可按 [README 的部署和验收步骤](../README.md) 在目标集群重新生成日志、Job 与调度事件记录。

- [x] M0 在 WSL K3s 验证 GPU 容器、Kubernetes Job、双任务并发和第三任务接续。
- [x] M1 验证 API、状态存储、任务控制器、MLflow 归档及统一产物协议。
- [x] M2 验证数据准备、分词器构建、模型配置、预检查报告和预训练样本缓存复用。
- [x] M3 验证真实预训练、继续预训练、模型继承和检查点恢复。
- [x] M4 验证指令微调和 GRPO。验证了自定义奖励、有效策略梯度和双 GRPO 作业并发。
- [x] M5 验证评估、模型版本、导出和重新导入后再次评估。
- [x] M6 完成工作台、WSL K3s 本机验收和独立双节点 Kubernetes 的通用部署验收。

## M0 交付与验证

1. 在本机 WSL 的独立 K3s 环境验证 NVIDIA 容器运行时和设备插件。此安装属于本地参考配置。
2. 使用标准 Kubernetes Job 和可配置的镜像、GPU 扩展资源名、RuntimeClass、StorageClass 验证资源分配。脚本使用当前或显式指定的 kubeconfig，能在其它 Linux 集群上运行。
3. 通过真实 CUDA 参数更新验证两个 Job 同时推进、第三个 Pod 等待扩展资源、释放资源后开始并读回持久化检查点。保留集群事件与训练日志。
4. 平台服务共用同一套 Kubernetes 清单基础。WSL 使用本地存储配置，多节点使用可跨节点访问的数据卷或对象存储配置。集群运行时、GPU 资源、存储、镜像与入口由管理员配置。

## 已取得的实测结果

- WSL Ubuntu 上的 K3s v1.37.3+k3s1 节点 Ready，NVIDIA Container Toolkit 1.20.2 的容器运行时能初始化 CUDA。设备插件 v0.19.1 识别 WSL，节点公布两个 `nvidia.com/gpu.shared` 额度。
- 运行 `gpu-1796385272-4263` 使用真实 CUDA 回归训练验证调度。两个独立作业的步数在同一观察窗口内分别从 440 增至 445、30 增至 40。第三个 Pod 报告 `Insufficient nvidia.com/gpu.shared`，第一个作业释放额度后第三个自动启动，读回持久卷上的上游检查点并完成 12 步。该验证的任务日志、调度事件和重载记录位于 `.smoke-results/gpu-1796385272-4263`。
- WSL 的 containerd 直连 Docker Hub 曾超时，通过预先下载并导入镜像恢复了本地调度。PyTorch CUDA 训练验证 `gpu-1796386626-2890` 中，两作业在同一观察窗口分别推进 25→65 步、30→65 步，第三个因 GPU 额度不足等待并接续，从第 71 步检查点恢复后又完成 12 步。日志和调度事件见 `.smoke-results/gpu-1796386626-2890`。
- 标准 `batch/v1` Job 构建器通过三个针对性测试。本地 GPU、通用 GPU 和通用 CPU 清单通过 API Server dry-run。通用配置覆盖外部镜像、PVC、GPU 资源名称、GPU 节点标签与容忍项。
- FastAPI 和 PostgreSQL 的初始控制平面镜像已构建。隔离容器中验证了任务记录提交、查询、列表及非法阶段顺序拒绝。K3s 本地覆盖层的 API 已 Ready，云集群示例覆盖层已通过渲染及 Kubernetes API Server dry-run。
- 首条实际平台链路已在 WSL K3s 验证。`tests/verify_data_pipeline.py` 上传 JSONL 并提交数据处理任务。试验 `344afb97-733c-47bf-95a5-4cfec2bcaed7` 规范化去重后得到 2 条训练、1 条验证和 1 条测试记录。控制器重启后，已完成作业的 UID `07b3b879-46b0-4038-adf0-1ea676a2d976` 保持一致。

- WSL K3s 七阶段流水线 `a72caffa-a1b1-4cbf-b2c2-8f1dde1f152d` 通过。四个训练阶段在 GPU 上完成，父模型 ID 逐阶段对应，GRPO 同时观测到非零组内奖励差异和非零梯度。评估测试集包含 177 个评分 Token，模型导出接口返回有效的 gzip 文件头。Linux CPU 执行器验证另外加载了导出模型和 Tokenizer，并验证了断点恢复权重与不中断训练一致。
- 平台级并发测试由 API 提交三个独立 GRPO 作业。A 与 B 分别从 20→58 步、21→62 步，且各自观测到非零梯度。C 同期因 `Insufficient nvidia.com/gpu.shared` 等待。取消 A 后，B 在原 Job UID 上继续到第 830 步，C 自动运行并完成 3 步。A 的第二次尝试读取第 450 步检查点，首次记录为第 451 步。控制器在该观察期间滚动重启，B 的 Job UID 保持一致。验证输出见 `.smoke-results/platform-20261204-203109/training.log`。
- WSL K3s 更新后的流水线 `544689c2-f9e4-4c14-aec1-e248339dfe1d` 为所有七个阶段登记了 MLflow ID。导出模型通过 API 重新上传，评估流水线 `796217e3-24e0-4596-9138-77dda81f8f98` 得到同样的 177 个评分 Token 和困惑度 `268.630598593406`。另核对 MLflow 中的模型包内容与平台导出一致，并验证了旧版模型包的重新导入。七阶段及重载日志见 `.smoke-results/platform-20261204-203109/verified-tracking-reload.log`。
- 工作台已在浏览器中展示 GRPO 的奖励曲线、步数、累计 Token、训练耗时和进程显存分配峰值。上述流水线的微型 GRPO 模型实测峰值为 21,066,240 字节，指标来自 PyTorch 的进程内统计。
- 通过通用覆盖层在本机 Docker 的独立双节点 kind Kubernetes v1.37.0 集群部署了平台。控制面和数据 Job 位于一个 Debian Linux 节点，训练和评估 Job 位于带 GPU 的另一个节点。流水线 `a01f570b-0c22-4e09-8d90-0ee39cf595e3` 完成七阶段，重新导入后的评估 `c8c1bcf6-de3b-4a6a-80a1-c305733fac5c` 重现 177 个评分 Token 和困惑度 `268.6306441858517`。两个节点在同一主机上，从同一个测试共享目录挂载 PVC。验证使用自带数据库和预导入镜像。
- kind 的双 GRPO 作业在同一窗口分别从 12→65 步、12→60 步。第三个作业因 GPU 额度不足等待，释放一个额度后自动运行并完成 3 步。取消首个作业时，另一个保持原 Job UID 并继续到第 860 步。首个作业从第 430 步检查点恢复，首次记录为第 431 步。完整验证输出见 `.smoke-results/platform-20261204-203109/kind-portability.log`。
- WSL K3s 和 kind 均通过 Parquet 上传与数据准备测试。相同的 20 条输入得到 12 条训练、4 条验证和 4 条测试记录，输出包含三个已处理样本，SHA-256 匹配上传内容。日志为同一验证目录下的 `k3s-parquet.log` 和 `kind-parquet.log`。

## 预检查、训练可观测性与镜像仓库

- 双节点 kind 使用通用覆盖层和本机私有 OCI 仓库。控制面、Web、数据处理与训练镜像均通过仓库提供。流水线 `a6884d9b-d9eb-465b-9240-efa23a114111` 完成七阶段，预训练读取 4 条分词缓存样本，GRPO 保存 6 条生成样例，模型重新导入后复现 177 个评分 Token 和困惑度 `268.6306441858517`。两任务在同一窗口分别从 16→60 步和 13→55 步，第三个因 GPU 额度不足等待并接续。第一个任务取消后从第 470 步恢复，另一个保持原 Job UID。完整记录见 `.smoke-results/observability-20261204/kind-registry-reconciled.log`。
- WSL K3s 使用更新后的控制器运行流水线 `66663561-ceb7-4e98-a25a-aef8ef34a58e`。七阶段均完成并登记 MLflow 实验，预训练读取 4 条缓存样本，实际参数量与预检查的 123,200 一致。GRPO 保存 6 条生成样例。模型重载后复现 177 个评分 Token 和困惑度 `268.630598593406`。完整记录见同目录下的 `k3s-controlled-release.log`。
- WSL K3s 实测失败的数据作业将异常保留在 PVC，可以通过 API 查看。浏览器已打开并核验 GRPO 作业日志、生成文本和分项奖励。常数奖励对照在第 1、2 步均显示组内零方差比例 `1.0` 和梯度范数 `0.0`。记录见同目录下的 `k3s-failure-log.json` 与 `constant-reward.json`。
- 更新时曾发现旧控制器在终止宽限期继续创建 Job，导致同一流水线采用不同镜像版本。控制器现在在收到 SIGTERM 后停止接收下一项工作，部署会替换旧控制器。WSL K3s 实测重启耗时 2.88 秒，评估 Job 的 UID 保持一致。首次大镜像导入曾在读取 Windows 挂载路径时短读，改用 WSL 的 Linux 文件系统完成导入。重启证据见 `k3s-controller-restart.json`。

## 网络共享存储验收

- 在本机独立的双节点 kind 集群中，使用私有 OCI 仓库、独立 PostgreSQL 和 NFSv4.1 的 `ReadWriteMany` 卷部署通用配置。控制面节点和 GPU 节点通过各自的客户端地址挂载同一网络端点。控制面原子写入文件，GPU 节点读到后写回，控制面再读回确认。挂载信息和读写日志见 `.smoke-results/nfs-portability-20261204`。
- 流水线 `3e3b85d1-2f82-40ba-9cdb-1de922e29ad3` 完成全部七阶段，读取 4 条预训练缓存样本并生成 6 条 GRPO 样例。将导出模型重新上传后，流水线 `91ec43d7-68a5-447d-b0ff-774eb51b75a5` 复现 177 个评分 Token 和困惑度 `268.6306441858517`。
- 双 GRPO 作业在同一采样窗口分别从 113→154 步、117→156 步，均记录到有效梯度。第三个因共享 GPU 额度不足等待，释放一个额度后执行 3 步并记录到梯度。取消首个作业后，另一个保留原 Job UID 并继续推进到第 924 步。首个作业从第 530 步检查点恢复，首次训练记录为第 531 步。验收脚本以退出码 0 结束，结果见 `.smoke-results/nfs-portability-20261204/confirmed-metrics/training.log`。
- 首次网络卷测试观察到作业完成状态先于末尾指标可见。复测脚本等待第三个作业的 3 步指标可读后才判定通过。工作台在作业结束后最多额外轮询 90 秒，补读末尾日志和已登记的生成样例。

首版实机验收按用户确认使用本机 GPU。WSL K3s 与双节点 kind 集群都运行在同一台物理主机。迁入其他 Linux 主机或云集群时，可按部署说明配置目标镜像、GPU、数据库和共享卷，再使用 `deploy/smoke/verify-platform.sh` 复测。

## 登录与角色权限验收

- PostgreSQL 测试覆盖旧版实验表升级、登录、会话过期和撤销、管理员创建账号，以及用户间的实验与产物隔离。项目测试共 15 项通过。
- 在本机双节点 Kubernetes 的隔离命名空间验证了真实 HTTP 登录。管理员可以创建普通账号、查看历史实验。匿名访问返回 `401`，普通账号访问管理接口返回 `403`，按 ID 访问其他账号的实验返回 `404`。退出后原会话失效。
- 普通账号登录后，流水线 `094b054e-d011-4e40-85fd-10bf436bac9e` 完成七阶段。导出模型经同一账号重新导入后，复现 177 个评分 Token 和困惑度 `268.6306441858517`。验收脚本以退出码 0 结束，记录见 `.smoke-results/auth-20261204/confirmed/training.log`。

## 资产版本与实验队列验收

- 项目测试共 17 项通过，覆盖独立任务、多个实验队列引用同一数据集、发布新版本后已提交任务继续引用原版本、跨账号拒绝和检查点快照保留。
- 本机双节点 Kubernetes 的隔离环境完成了资产分叉验收。原预训练仍在运行时，第 300 步检查点 `26632517-a1df-53d3-abfb-81304107668e` 被另两条队列引用。完整恢复从第 301 步开始，权重分支的 SFT 从第 1 步开始。原队列后续任务按序接续，两条分支复用同一数据集版本，独立评估任务产出了对比报告。记录见 `.smoke-results/asset-queue-20261204/confirmed-asset-queue.log`。
- 实验 `65fca287-209f-4511-86c7-634a9e35ac7b` 验证了失败策略。失败任务、引用其输出的任务、独立后续任务的最终状态分别为 `failed`、`blocked`、`succeeded`。记录见 `.smoke-results/asset-queue-20261204/failure-policy.log`。
- 使用原 `/api/pipelines` 接口完成七阶段回归流水线 `a2bb6d6e-bbeb-4673-8f40-b3fbb33ada85`。导出模型重新导入后复现 177 个评分 Token 和同样的困惑度。记录见 `.smoke-results/asset-queue-20261204/legacy/training.log`。

## 工作台首页与集群界面验收（2026-12-05）

- 用户登录默认进入工作台首页，展示账户范围内的资产、任务状态、近七天任务提交量、近期任务和资产。数据库汇总独立于列表分页，测试以超过 100 个任务验证无截断，并覆盖跨账号隔离。任务页面默认全部任务，实验队列可切换。
- 管理员默认进入集群管理，已在本机读取节点、CPU/内存用量、Deployment/StatefulSet/DaemonSet、Pod、Service、Ingress/Gateway、PVC、异常事件及可选 KubeVirt 资源。普通用户访问 `/api/admin/cluster` 实测返回 403。
- WSL 硬件采集服务每 15 秒更新一次真实 CPU/GPU 快照。实机显示 Core Ultra 7 270K Plus、RTX 5070、约 11.94 GiB 物理显存及动态利用率和温度。Kubernetes 显示 1 个就绪节点、24 核、约 15.36 GiB 内存、2 个共享 GPU 调度额度。整卡显存包含其他宿主程序使用量，不等于训练任务的进程显存。
- 当前没有 KubeVirt，虚拟机页显示未接入及 WSL2 节点信息；网络页展示当前实际 Service，未创建不存在的网关或虚拟机记录。采集状态区分未安装、权限不足、失败和过期。
- 登录页只保留品牌、用户名、密码、显示密码、登录和结果反馈。资产、任务、流水线表单、指标、日志、结果及账号管理中的冗余说明已清理；内部任务标识和产物路径默认折叠。
- 后端 27 项测试通过，包含真实 PostgreSQL 的汇总与权限测试、资源单位转换、终态 Pod 不占 GPU 额度、缺失指标及过期硬件快照测试；前端 TypeScript/Vite 构建通过。浏览器实测用户登录和首页、资产和任务界面、管理员集群概览及负载/网络/存储/虚拟机/账号页，并检查 1440px 与 390px 布局。
- 本机 K3s 已部署控制面 `dashboard-20261205` 和 Web `dashboard-20261205-r2`；工作镜像保留 `handoff-20261205`。实时 HTTP 检查结果保存在 `.smoke-results/ui-refresh-20261205/cluster.json`。项目入口保持 `http://127.0.0.1:18089/`，启动脚本同时维护本机硬件采集与端口转发。

## 训练监测后端验收（2026-12-05）

- 共享记录器扩展到训练与验证损失、梯度裁剪前后范数、梯度 RMS/最大绝对值/零值和非有限比例、参数范数、实际学习率及各参数组学习率、步耗时、吞吐和训练进程显存。采样间隔通过 `logging_steps` 配置，验证日志不混入上一条梯度数据。NaN/Inf 以 null 和诊断字段记录。
- 原始指标接口兼容末尾 500 条的旧调用，新增 attempt、增量游标和可配置条数。曲线接口返回指标说明、单位、统计及点数组；支持按步数区间选取和渐进 min/max 降采样，候选点内存受 `max_points` 约束。
- 项目 31 项测试全部通过，包括真实 PostgreSQL 的权限/分页/attempt 查询、半行并发读取、NaN 处理、峰值保留和真实 PyTorch 梯度数值测试。
- 本机 RTX 5070 使用 24,416 参数微型模型完成预训练 `b2713b8a-2683-413f-b13e-bf8cafc96125`、完整恢复 `32afaf83-948d-40e8-bc78-ba65f711cfbb`、继续预训练 `789a90c2-85c7-452a-83f2-61aef06332d9`、SFT `0be27cfc-5c76-485b-9341-308c43f5901d` 和 GRPO `c17e28bd-c235-48b2-9a54-8d499579593e`。恢复首次步数为 4；继续预训练按每两步采样；检查梯度范数、学习率、参数范数及显存曲线均存在，非零梯度和有限数值断言通过。SFT 与 GRPO 均在任务结束前读到了指标。
- 实机脚本以 PASS 退出，完整证据见 `.smoke-results/training-metrics-20261205/verified.json`。控制面部署 `metrics-20261205-r2`，训练镜像为 `metrics-20261205`；前端使用现有版本，新增曲线的接入契约见 [训练监测接口](training-metrics-api.md)。
- 首次实机检查发现控制器残留显式 `TRAINING_IMAGE` 覆盖 ConfigMap，旧镜像任务被验收脚本拒绝。已移除该覆盖并核实新 Job 的镜像后重跑。第二轮的 Web 滚动更新曾使入口短暂返回 503，改用独立 API 端口并通过 `--resume` 复用已完成任务，最终验证通过。

## Hugging Face 导入与详细训练参数（2026-12-05）

- 后端增加模型/数据集 Hub 导入、进度查询、按阶段训练配置 Schema 和实际配置查询接口。导入使用原生 CPU Job；产物注册为可复用资产版本，并记录 commit SHA、文件哈希、字段映射和数据截断信息。训练仍使用 GPU Job，参数通过严格 Schema 校验后显式传入 Trainer/GRPOConfig。
- 项目环境和真实 PostgreSQL 下 39 项测试全部通过。覆盖导入权限隔离、未知字段/错误类型/不适用参数拒绝、数据版本固定及字段映射、导入 Job 不占 GPU，以及代理配置不传播到训练 Job。Python 编译和 `git diff --check` 通过。
- 本机双节点 kind 集群从 Hub 导入 `hf-internal-testing/tiny-random-gpt2`，实际参数 111,968，固定 revision `71034c5d8bde858ff824298bdedc65515b97d2b9`；数据为 `Salesforce/wikitext` 的 `wikitext-2-raw-v1`，固定 revision `b08601e04326c79dfdd32d625aee71d232d685c3`。每个 split 读取前 32 行并过滤空行，最终 train/validation/test 为 20/22/14 行。
- 模型导入任务 `6887a149-5c0a-42b3-9851-c4357dfae7f7`、数据导入 `0c6e4a50-e8c2-487f-ac99-fc66b4cf4348` 成功。RTX 5070 训练任务 `a23e2d5a-60cf-424f-a69d-4bdd1704ee8f` 完成 8 次优化器更新，gradient_accumulation=2、sequence_length=32。实际 AdamW betas=0.8/0.95、eps=1e-7、weight_decay=0.03；warmup_steps=2、cosine 调度和每一步实际学习率全部匹配断言，裁剪后范数不超过 0.5，验证出现在 2/4/6/8 步。PyTorch 峰值 allocated 为 22,737,920 字节，不代表整卡显存。
- 恢复任务 `ae54d97a-95f3-47e7-9225-46a4e89c8a5f` 从第 4 步检查点恢复，首次更新为第 5 步并完成第 8 步。评估任务 `23700985-814b-499d-926e-19d102ad5c96` 加载训练后的模型，评分 2,126 个 Token，困惑度 940.3803403322505，并导出模型包。该随机微型模型用于接口和执行验收，未进行效果优化。
- WSL K3s 使用新版执行器完成预训练、恢复、继续预训练、SFT、GRPO 的 GPU 回归，五个任务都在运行期间读取到指标。额外高级参数实测：SFT `cded7d24-4036-4f8e-978d-ca4066935901` 使用 BF16、融合 AdamW、自定义 prompt_template、data_seed；GRPO `1c07d439-75cc-42b6-9cb6-4c28b6f4e868` 使用 BF16、num_iterations=2、自定义 epsilon/epsilon_high、batch 奖励缩放、top_k/top_p/temperature/repetition_penalty 和 warmup_ratio。两者实际参数与请求匹配，均有非零梯度且裁剪后不超过 0.3。
- 框架源码核对发现 TRL 0.24.0 的 GRPO RepeatSampler 使用 seed、不使用 data_seed，已将 GRPO 的 data_seed 改为提交时拒绝。显式 chat_template 与纯文本数据不匹配时同样报错。GRPO/SFT 最终高级参数验证使用 `hf-20261205-r4`；Hub 全链路验证使用 r3，r4 对该链路参数映射未作变更。
- 当前 WSL K3s 与本机 kind 控制面、训练镜像均更新为 `hf-20261205-r4`。本次没有修改或部署前端；前端接入和参数兼容要求见 [交接文档](frontend-backend-handoff.md)。完整接口见 [Hugging Face 训练接口](huggingface-training-api.md)。
- 网络条件：WSL K3s 的 Hub 直连超时，Windows 代理只监听 localhost。导入任务如实失败并保存错误，没有改用宿主机下载冒充 Job 导入成功。尝试启动本地反向代理桥接被自动审批拒绝（`blocked by policy`，未提供更具体原因），未启动相关进程，也未保留桥接代码。改用已有本机 kind 集群的正常网络出口完成 Hub 全链路验证；WSL 的 Hub 导入仍需配置 Pod 可达的网络出口，可通过 `HUB_IMPORT_*` 部署参数提供。
- 验收脚本为 `tests/verify_huggingface_training.py`、`tests/verify_training_options.py`、`tests/verify_training_metrics.py`。证据保存在 `.smoke-results/huggingface-training-20261205/verified.json`、`advanced-options.json` 和 `.smoke-results/training-metrics-20261205/verified.json`。前次指标验收文件已备份到本次证据目录的 `previous-metrics-*`，r2 Hub 验收保留为 `verified-r2.json`。

## 2026-12-12 工作台与后端联调

本机 WSL K3s 更新 Web 镜像至 `unified-20261212-r2`，控制面及训练执行器继续使用 `hf-20261205-r4`。浏览器通过工作台提交继续预训练任务 `5e9868d6-5ea2-41c0-9391-261c204759fc`，RTX 5070 完成 3 步，执行参数中 weight_decay 为 0.042，登记第 1、2、3 步检查点和最终模型。核对了配置详情、训练和验证损失、裁剪前后梯度曲线。

模型导入 `eadb9b0b-cdf0-48ff-bd34-b182e2556f39` 与数据集导入 `ace46d79-6fd3-44f1-b223-fa94e86264b3` 均通过页面提交，API 返回 202，容器访问 Hub 时报告 Network is unreachable。已验证导入失败详情和非法仓库名的 422 提示。当前 WSL K3s 尚需 Pod 可达的 Hub 出口。
