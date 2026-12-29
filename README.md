# TrainCloud

[技术架构与设计](docs/architecture/README.md) 从功能架构、概念架构、逻辑架构和三节点部署全景开始，按技术分篇说明调度、存储、实时计算与训练交付。

[技术目录与单张原图](docs/architecture/README.md#技术目录) · [PDF 合订本](output/pdf/TrainCloud-Architecture.pdf) · [横版图册](output/pdf/TrainCloud-Figures.pdf) · [Draw.io 源文件](docs/architecture/TrainCloud.drawio)

图册记录的是 `573da03` 的部署和队列行为。当前版本支持草稿、虚拟结果和按依赖并发执行，操作步骤见[资产和实验队列 API](#资产和实验队列-api)。

管理员可从「集群管理 → [组件管控](deploy/ops/README.md)」查看 Redis、HDFS、Kafka、Flink、Kueue 和 PostgreSQL 的实例与运行状态，执行巡检、快照、主备切换、队列控制等受限操作并查看操作记录。管理入口为 `/admin#components`。

云端 API 使用 [Redis 与 Sentinel](deploy/redis/README.md) 共享训练曲线、SSE 回放、节点容量及监控快照，也加速登录限流、注销和验证码防重放检查。Redis 异常时自动回源。未启用 Redis 的部署沿用原有行为。

云端任务详情支持 [Kafka、Flink 和 SSE 实时监测](deploy/stream/README.md)。训练时查看增量曲线、日志、30 秒统计、异常提示和模拟积分预估，结束后核对账单。订阅参数及断线续读见[训练监测接口](docs/training-metrics-api.md)。

云端 HDFS 支持 NameNode 主备自动切换。训练客户端会探测当前 Active，切换时重试元数据请求。安装、原位迁移、故障演练和恢复边界见 [HDFS 高可用说明](deploy/cluster/ha/README.md)。

云端工作台在预训练、继续预训练和 SFT 中可选 **2 个训练节点** 和 **HDFS**。默认使用单节点和共享卷。API 在 `config` 中传入 `{"workers":2,"dataset_storage":"hdfs"}`，`resources` 仍按每个容器填写。Kueue 统一管理云端 Job 准入，排队期间不扣积分。双机任务占一个任务名额和两份资源，账单时长为两容器运行秒数的平均值。[集群部署及实测脚本](deploy/cluster/README.md)包含组件安装、训练恢复与副本检查。

网页配色、训练曲线 Logo 和工作台界面规范见 [TrainCloud 设计文档](DESIGN.md)。

TrainCloud 将模型训练的七个阶段作为 Kubernetes 作业执行。用户选择模型、数据、训练参数和 GRPO 奖励配置，平台负责调度、状态、监控和产物管理。项目范围、里程碑与验收条件见 [实施方案](docs/implementation-plan.md) 和 [实施进度](docs/implementation-progress.md)。

后端支持将公开 Hugging Face 模型、数据集导入为可复用资产版本，并按阶段配置详细训练参数。参数使用严格白名单校验，实际采用的 Trainer 与优化器配置可查询。接口示例、支持范围、网络出口配置与前端待办见 [Hugging Face 训练接口](docs/huggingface-training-api.md) 和 [前后端交接](docs/frontend-backend-handoff.md)。

云端服务器使用[固定 CPU 计算节点](deploy/overlays/cpu-demo/README.md)。管理员预先将计算节点加入 K3s。任务提交后由 Kubernetes 选择已有节点，资源不足时等待，任务结束后节点留在集群中。默认本地部署保留原 GPU 调度。

维护现有部署前请先看[云端服务器运维交接](docs/cloud-operations.md)，其中列出访问入口、证书续期、节点与存储、线上配置差异和只读检查命令。

## 租户与训练计费

每个已激活账号拥有一个个人租户，改名或换绑邮箱不改变归属。普通用户在「用量与账单」(`/billing`) 查看配额、累计资源时长和逐次执行明细，点击阶段名称可打开任务。管理员在 `/admin/billing` 搜索并选择账号，点击「租户设置」修改配额、费率或停用普通账号。停用立即撤销全部会话，阻止再次登录和新任务准入；已准入任务继续运行。管理员可取消任务，只有任务所有者可以发起重试。

| 资源 | 默认并发上限 | 每单位小时模拟积分 |
| --- | ---: | ---: |
| 任务 | 4 个 | 不单独收费 |
| CPU | 8 核 | 100 / 核 |
| 内存 | 16 GiB | 10 / GiB |
| 本地临时磁盘 | 32 GiB | 1 / GiB |
| GPU 调度额度 | 4 个 | 1000 / 额度 |

在「发起任务」中，可拖动滑块或输入精确数值。容器配置按当前账号的单价显示每小时模拟积分、每分钟预估值和各项资源的费用。默认资源随任务参数调整，手动修改后会保留申请量，并列出推荐配置的费率，点击「使用推荐值」可恢复自动调整。双机训练按每台填写，页面显示两台同时运行的合计速率。流水线核对表逐阶段显示费率。训练步数等参数可能改变运行时长，相同资源申请的小时费率保持一致。

配额只是租户上限。实际能同时运行多少任务取决于集群容量。GPU 额度可设为 0，时间切片仍按共享额度统计。单个任务申请超过租户上限时返回 422。多个任务合计暂时超限时，任务排队并显示等待原因。控制器在 PostgreSQL 事务内按租户串行预留额度，确认提交预留后才创建 Job。已准入但仍在等待 Kubernetes 调度的任务占用租户额度，尚未开始计费。

七个阶段和两个导入阶段都按执行次数单独记账。每次的模拟积分等于容器运行秒数除以 3600，再乘以各项申请量与准入单价的乘积之和。内存和临时磁盘按 1024 MiB 换算为 1 GiB。按次四舍五入到小数点后六位。使用 Kubernetes 的 worker 容器起止时间，主动取消运行中的任务按控制器发起删除时截止。失败按已记录的时长结算。起止时间缺失或异常时显示「未计费」，不推算时长。任务重试沿用任务 ID，执行次数递增，重新申请额度并锁定当时的费率。积分只用于模拟记账，不涉及支付或余额扣款。

新账号自动获得默认租户策略。Job 使用共享卷的 `subPath` 挂载本次执行目录，已选模型、数据、恢复点和插件只读挂载。部署必须保证控制器与工作容器对执行目录具有兼容的文件权限。当前采用应用层租户和任务挂载隔离，共用 Kubernetes 命名空间，未提供租户自选容器或执行任意代码的权限。

## 用 Apifox 查接口和联调

打开 Apifox 的 **CloudComputing** 项目（`9165743`），确认左上角为默认分支 **`main`**。按前置 URL 选择云端服务器，或选择已启动的「WSL 本地部署」环境，填写个人本地变量 `email` 和 `password`，在「接口管理 → TrainCloud → 登录与会话」依次运行 `Login` 和 `Me`。

见 [Apifox 使用与同步指南](docs/apifox.md)，包括环境、Cookie、CLI 和同步排查。没有团队权限时，仍可直接查阅 [OpenAPI 文件](reference/TrainCloud.openapi.json) 和 [前后端交接](docs/frontend-backend-handoff.md)。

## 提交与部署

接口变更时，把后端实现、`reference/TrainCloud.openapi.json` 和相关 `docs/*.md` 放在同一次评审中。合入 `main` 后，Apifox 通过 Git Webhook 同步文件，GitHub Actions 独立执行测试并发布到云端服务器。仅修改文档也会触发这条发布流程。

运行 `./deploy/ci/publish.ps1 -Message "描述本次改动"` 会提交全部已跟踪改动及已暂存文件，再推送当前分支。新文件先用 `git add -- 文件名` 指定。只想提交部分改动时，单独选择文件或改动块并使用普通 Git 命令。见 [发布与回滚](deploy/ci/README.md) 和 [GitHub Actions](https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml)。

## 获取源码

[GitHub 仓库](https://github.com/LynxPeng/CloudComputing) 已公开，默认分支为 `main`。在 Linux 或 WSL 中可直接克隆。

```bash
git clone https://github.com/LynxPeng/CloudComputing.git
cd CloudComputing
```

在本机搭建 Demo 时使用 [WSL K3s 参考环境](#本地参考环境)。已有 Linux Kubernetes 集群时，按 [迁移步骤](#迁移到另一套-linux-kubernetes-集群) 准备目标镜像仓库、GPU、数据库，以及保存训练数据和检查点的共享持久卷。验收脚本在当前部署机生成 `.smoke-results/`，该目录由 Git 忽略。

## GPU 集群验证

在具备 `bash`、`kubectl` 和目标集群访问权限的 Linux 或 WSL 中运行以下命令。集群须已提供两个可调度 GPU 额度，以及能由这些作业共同访问的持久卷。

```bash
KUBECONFIG=/path/to/kubeconfig \
GPU_RESOURCE=nvidia.com/gpu \
STORAGE_CLASS=your-rwx-storage-class \
STORAGE_ACCESS_MODE=ReadWriteMany \
bash deploy/smoke/verify-gpu.sh
```

脚本使用标准 `batch/v1` Job。换集群时通过 `TRAINING_IMAGE` 设置可拉取的镜像，通过 `RUNTIME_CLASS` 设置集群要求的运行时（可省略）。`GPU_RESOURCE` 可使用集群注册的共享资源，也可使用两张物理卡提供的 `nvidia.com/gpu`。建议使用专用 `SMOKE_NAMESPACE`，并在运行前确认该 GPU 资源池在本次验收中可用额度恰好为两个。大于两个额度的集群应先提供一个限于指定测试节点的验收资源池。

测试输出保存到 `.smoke-results`，同时保留对应测试命名空间中的 Job 日志、事件和检查点，便于展示和复核。测试先执行一次单任务 CUDA 计算，再验证双任务实际推进、第三任务因 GPU 等待、释放后接续及跨 Job 读取检查点。

在暂时无法下载 PyTorch 镜像时，可用标准 Python 镜像执行 CUDA 驱动版的轻量回归训练，用于确认 GPU 调度和存储通路。它仍然在 GPU 上更新权重。PyTorch 和各训练阶段需要独立验证。

```bash
RUNTIME_CLASS=nvidia TRAINING_IMAGE=python:3.11-slim \
SMOKE_PROGRAM="$PWD/deploy/smoke/train_cuda_driver.py" \
bash deploy/smoke/verify-gpu.sh
```

### 本地参考环境

1. 在 WSL Ubuntu 上使用 Windows 的 NVIDIA 驱动。按照 [NVIDIA 安装说明](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) 在 WSL 安装 Container Toolkit。GPU 驱动映射说明见 [CUDA on WSL](https://docs.nvidia.com/cuda/wsl-user-guide/index.html)。
2. 在专用 WSL 发行版中以 root 运行 `bash deploy/local/install-k3s.sh`，随后执行 `systemctl start k3s`。已有 Kubernetes 集群可跳到 GPU 配置验证。
3. 查看 `kubectl get runtimeclass` 中是否有 `nvidia`。使用 `kubectl label node <gpu-node> traincloud.io/local-gpu=true` 标记本地测试节点，再执行 `kubectl apply -f deploy/local/nvidia-sharing.yaml`。该清单用于自行管理的本地参考环境。云集群使用其已有的设备插件与 GPU 配置。
4. 在 `kubectl describe node <gpu-node>` 中检查是否有两个 `nvidia.com/gpu.shared` 额度，然后执行 `RUNTIME_CLASS=nvidia bash deploy/smoke/verify-gpu.sh`。单节点 K3s 可使用默认本地存储类和 `ReadWriteOnce`。

若 WSL 的 containerd 无法访问镜像仓库，可以将 K3s 官方离线包及所需工作负载 OCI 镜像下载到可联网的主机，校验来源后通过 `k3s ctr images import <bundle>` 导入。若从 Windows 挂载盘读取大镜像时发生短读，先将文件复制到 WSL 的 Linux 文件系统。将镜像提交到云集群时，使用目标节点能访问的镜像仓库。[K3s 离线安装说明](https://docs.k3s.io/installation/airgap)

## 构建和部署

**开发环境使用空 PostgreSQL 数据库。** 为新实例创建独立数据库，将 `traincloud-database` 的 `database-url` 指向该库。API 和控制器启动时按 [schema.sql](traincloud/schema.sql)、[stream.sql](traincloud/stream.sql) 和 [operations.sql](traincloud/operations.sql) 创建表和索引。相同结构可重复启动，已存在的表不会被修改或清空。结构变化时请换用空开发库，重新创建管理员、登记资产和配置可选组件。切换前停止关联任务并核对库名和存储卷。

基础 CPU 集群使用 [cpu-demo](deploy/overlays/cpu-demo/README.md)。安装 Kueue、HDFS、Redis 和事件流后使用 [cpu-cluster](deploy/overlays/cpu-cluster/README.md) 渲染完整应用清单。可选[组件管控](deploy/ops/README.md)与流处理一起部署。

在项目根目录构建四个镜像。控制平面读取 `DATABASE_URL` 连接 PostgreSQL，控制器根据任务依赖和状态创建原生 Kubernetes Job。

```bash
docker build -f containers/control-plane.Dockerfile -t traincloud/control-plane:dev .
docker build -f containers/data-worker.Dockerfile -t traincloud/data-worker:dev .
docker build -f containers/training-worker.Dockerfile -t traincloud/training-worker:dev .
docker build -f containers/web.Dockerfile -t traincloud/web:dev .
```

- **本地集群**使用 `deploy/overlays/local`，部署 API、任务控制器、工作台和 PostgreSQL。先创建 `traincloud` 命名空间及其中的 `traincloud-database` Secret。Secret 包含 PostgreSQL `password` 和与其匹配的 `database-url`，后者指向 `traincloud-postgres:5432/traincloud`。为节点准备镜像后执行 `kubectl apply -k deploy/overlays/local`。
- **其他 Kubernetes 集群**可基于 `deploy/overlays/cloud-example` 配置控制平面、网页、数据与 GPU 工作镜像，提供连接已有 PostgreSQL 的 `traincloud-database` Secret，以及 `traincloud-artifacts` PVC。多节点上，该卷需能被服务和工作 Pod 共同读写，例如使用支持 `ReadWriteMany` 的存储类。节点需要 NVIDIA GPU 运行时和设备插件。通过 ConfigMap 设置目标集群实际的 `GPU_RESOURCE`、可选的 `RUNTIME_CLASS`、`GPU_NODE_SELECTOR`、`GPU_TOLERATIONS` 和 `WORKER_IMAGE_PULL_SECRETS`。云集群无需复制 WSL 的 NVIDIA DaemonSet。
- **实验跟踪**可使用 `deploy/overlays/local-tracking`，在本地部署独立的 MLflow 服务和持久卷。云部署可以在 ConfigMap 中指定已有的 `MLFLOW_TRACKING_URI`，并要求其为新实验提供代理产物存储，例如共享文件系统或 S3。
- 通过 `kubectl -n traincloud port-forward svc/traincloud-web 8080:8080` 在本机打开 `http://127.0.0.1:8080`。API 文档可单独用 `kubectl -n traincloud port-forward svc/traincloud-api 8000:8000` 后访问 `/docs`。这些入口以受信团队的私有访问为使用范围。

本机覆盖层使用控制面 `lineage-20261212-r2`、Web `lineage-20261212`、训练执行器 `hf-20261205-r4` 和数据执行器 `handoff-20261205`。构建本机部署镜像时，将上面命令中的 `:dev` 换成对应标签，并导入 WSL K3s 的镜像存储。已部署的本机项目可以在 Windows 项目根目录执行下列命令。

```powershell
./deploy/local/start-project.ps1
```

脚本启动已有 K3s，等待 API、控制器、Web 和 MLflow 就绪，并保持 WSL 后台进程及可自动重连的端口转发。工作台入口为 `http://127.0.0.1:18089/`，API 文档为 `http://127.0.0.1:18088/docs`。重启 Windows 或执行 `wsl --shutdown` 后重新运行该脚本。它只启动已部署的项目，不负责首次安装或构建镜像。

前后端交接接口可通过 `python tests/verify_handoff_api.py http://127.0.0.1:18089` 实机复测；脚本会使用登录账号新建一组资产和队列，执行微型 GPU 预训练、完整恢复、提升、下载重导入和评估。

本地参考配置允许管理员上传和运行 Python 奖励与评测插件。普通用户可选择内置奖励、评测指标和加权组合。云端示例默认关闭 Python 插件。仅在信任管理员和作业代码时，在 API 和控制器按需启用 `ALLOW_PYTHON_REWARDS` 和 `ALLOW_PYTHON_METRICS`。两项权限独立，插件在对应工作容器中执行。详见[评测函数示例](docs/training-evaluation.md#python-评测函数)。

### 本地前端连接云端服务器

在 `web/.env.development.local` 写入下面一行，保存后重启 Vite。该文件不参与 Git 提交和镜像构建。

```dotenv
TRAINCLOUD_API=https://101.200.144.116
```

从项目根目录运行 `npm --prefix web run dev`，按终端打印的 `[TrainCloud] /api` 确认目标服务。用终端显示的 `http://localhost:<端口>/` 打开用户入口，管理入口为同一地址下的 `/admin`。**远程模式的注册、上传、训练和删除均会修改云端服务器上的数据。** 本地与线上站点各自登录，邮件验证链接仍打开线上站点。

浏览器只请求同源的 `/api/…`，由 Vite 转发到目标服务并校验证书。目标地址只填站点根地址，无需追加 `/api` 或开放后端跨域。仅在本机运行开发服务器。未登录时访问本地 `/api/auth/me` 应返回 401。

终端中的 `TRAINCLOUD_API` 环境变量优先。移除该变量和本地配置行并重启后，代理恢复为 `http://127.0.0.1:18088`，需要先启动本机 API。连接失败时不会自动切换环境。

### 迁移到另一套 Linux Kubernetes 集群

1. 将四个 OCI 镜像推送到目标节点可访问的镜像仓库。给各镜像使用固定版本标签或摘要。私有仓库需要为 API、控制器和 Web 的 Pod 配置 `imagePullSecrets`，并通过 `WORKER_IMAGE_PULL_SECRETS` 给动态创建的作业传递拉取凭证。
2. 从 `deploy/overlays/cloud-example` 创建目标环境覆盖层，填入镜像、GPU 资源名称和节点调度参数。为目标命名空间提供数据库 Secret 和共享 PVC。存储需允许容器用户和组 `10001` 读写，满足跨节点需求时选择支持 `ReadWriteMany` 的卷。
3. 用目标 kubeconfig 对覆盖层执行 `kubectl apply --dry-run=server -k <overlay>`，再执行实际部署。等控制面和工作台 Ready，并核对控制器 Pod 内的 `WORKER_IMAGE` 与 `TRAINING_IMAGE` 后，运行七阶段集成检查。在拥有两个可调度 GPU 额度的验收范围内追加 `--lifecycle`。记录节点、PVC、作业及镜像拉取事件，作为迁移结果。

## 账户与登录 API

| 网页地址 | 登录账号 | 登录后的页面 |
| --- | --- | --- |
| `/` | 普通用户 | 个人工作台，查看资产数量、任务状态、近七天提交量和近期任务 |
| `/admin` | 管理员 | 集群管理，查看节点、工作负载、网络、存储、虚拟机和事件 |
| `/admin/users` | 管理员 | 账号管理 |
| `/admin/workspace` | 管理员 | 全平台工作台 |

可直接收藏各页面地址。同一个浏览器可同时登录普通用户和管理员。刷新时各自恢复会话，退出只影响当前入口。

| 接口 | 数据范围 |
| --- | --- |
| `GET /api/overview` | 当前账号的资产、版本、实验队列、任务计数及近期记录；管理员查看全平台汇总。 |
| `GET /api/admin/cluster` | 管理员只读集群快照，包含节点、Pod、工作负载、网络、PVC、虚拟机及异常事件；普通用户返回 403。 |

集群采集使用 `traincloud-api` ServiceAccount 的只读 RBAC，CPU/内存用量来自 Metrics API。每个数据源返回独立状态，未安装、无权限或采集失败不会伪装成零用量。本机启动脚本同时运行 `traincloud-hardware-collector`，每 15 秒从 WSL 的 CPU 信息和 `nvidia-smi` 更新 `traincloud-hardware` ConfigMap；超过 60 秒的样本标为过期。物理显存/利用率是整卡数据，GPU 调度额度来自 Kubernetes 资源分配，两者分别呈现。其他集群可不配置 `HARDWARE_CONFIGMAP`，或提供相同快照结构的采集适配器。

虚拟机页读取已安装的 KubeVirt API；当前 WSL K3s 未安装 KubeVirt，页面显示未接入及 WSL2 节点信息。集群页面目前提供查看和筛选，不提供资源删除或虚拟机启停操作。

### 开通账号

普通用户从 `/` 点击「注册账号」，填写邮箱、设置并确认密码（9 至 128 个字符），完成人机验证。用户名留空时生成 `user_` 加 16 位随机十六进制字符。邮箱及用户名去除首尾空格、转成小写后分别唯一，用户名为 3–64 位英文字母、数字或 `._-`，首位为字母或数字。请在 30 分钟内点击邮件链接，网页会自动激活账号，随后用注册时设置的密码登录。若非本人注册，请勿点击链接。待激活申请不能登录，过期后可以重新注册。右上角账号菜单中的「个人资料」支持修改用户名、换绑邮箱及改密。

管理员和普通用户均使用邮箱与密码登录。管理员可直接开通已核实邮箱归属的普通用户，公开注册始终只能生成普通用户。部署后在终端创建首个管理员，按提示输入并确认密码。

```bash
kubectl -n traincloud exec -it deployment/traincloud-api -- \
  python -m traincloud.accounts create-admin admin admin@example.org
```

HTTP 验收脚本通过 `SMOKE_EMAIL` 和 `SMOKE_PASSWORD` 读取账号。默认使用普通用户入口，管理员测试设置 `SMOKE_PORTAL=admin`。仅在本地提供凭据。

### 启用自助注册

在 API 所在命名空间提供可选 Secret `traincloud-registration`。仅 API Deployment 引用它。未配置时注册返回 503，已有账号仍可登录。不要将密钥、邮件链接或实际地址写入仓库或 Apifox 共享变量。

| 环境变量 | 用途 |
| --- | --- |
| `AUTH_PUBLIC_ORIGIN` | 用户访问的 Web 源地址，如 `https://train.example.org`，不含路径。仅本机回环地址可用 HTTP，如 `http://127.0.0.1:18089`。 |
| `ALTCHA_HMAC_KEY` | [ALTCHA](https://github.com/altcha-org/altcha) 注册挑战专用签名密钥。用 `openssl rand -hex 32` 在部署端生成并保密，至少 32 个字符，所有 API 副本使用同一个值。无需向第三方申请密钥。 |
| `SMTP_HOST`、`SMTP_FROM` | SMTP 主机和允许发信的地址。 |
| `SMTP_PORT` | 默认 587，使用 STARTTLS。465 使用隐式 TLS。 |
| `SMTP_USER`、`SMTP_PASSWORD` | 服务要求认证时成对配置，使用发信授权码或专用凭据。 |

ALTCHA 的浏览器组件随 Web 打包，仅进入注册页时加载。FastAPI 使用 [Python 官方库](https://github.com/altcha-org/altcha-lib-py) 在本地签发、校验挑战。挑战有效期为 120 秒，已使用的随机标识由 PostgreSQL 去重。换密钥会使尚未提交的挑战失效。浏览器需使用 HTTPS 或回环地址。

Web 网关按来源 IP 将注册请求的平均速率限制为每分钟 5 次，允许短时突发，超过上限返回 429。网关后方若还有代理或 NAT，部署时检查来源 IP 是否被合并。直接访问 API 不经过该网关。注册与换绑对同一收件地址合计每小时最多 5 封，至少间隔 60 秒。同一浏览器可在成功页倒计时结束后重发。重发成功后旧链接立即失效，发信失败时原链接继续有效。待激活申请的有效期始终从首次注册起算 30 分钟。

课程演示可配置专用的网易 163 邮箱。SMTP 主机填 `smtp.163.com`，端口填 `465`，用户名和发件人均填完整邮箱地址，密码项填 SMTP 授权码。参见 [授权码说明](https://consumer.huawei.com/cn/support/content/zh-cn15872099/) 和 [SMTP 参数](https://support.huaweicloud.com/usermanual-astroflow/astroflow_05_0025.html)。实际发送额度和投递结果以服务商为准。

将以上键值放在仓库外权限受限的环境文件中。首次创建 Secret 后确认目标 API Deployment 已有 `envFrom.secretRef` 引用（见 [API 模板](deploy/base/api.yaml)），再滚动重启。已有部署的应用代码发布不会自动修改集群清单。

```bash
kubectl -n traincloud create secret generic traincloud-registration --from-env-file=/secure/traincloud-registration.env
kubectl -n traincloud rollout restart deployment/traincloud-api
kubectl -n traincloud rollout status deployment/traincloud-api
```

上线前通过真实浏览器验证注册、收信和激活。邮件链接由配置的 Web 地址生成，一次性令牌通过 URL 片段交给页面，服务器只持久化令牌摘要。待激活申请仅保存密码的 Argon2 哈希。注册和换绑链接互不通用。已过期的记录在后续写入账号或申请时清理，激活时独立校验有效期。

### 接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/auth/registration-challenge` | 获取不可缓存的 ALTCHA v2 注册挑战（`parameters`、`signature`） |
| `POST /api/auth/register` | 提交 `email`、`password`、ALTCHA 返回的 Base64 验证结果 `captcha_token` 和可选 `username`，成功发信返回 204 |
| `POST /api/auth/resend` | 同一浏览器提交原 `email`，自动携带专用 HttpOnly Cookie，成功返回 204 |
| `POST /api/auth/activate` | 提交一次性 `token`，成功返回 201 和普通用户资料 |
| `POST /api/auth/login` | 提交 `email` 和 `password`，设置会话 Cookie，返回 `id`、`email`、`username` 和 `role` |
| `GET /api/auth/me`、`PATCH /api/auth/me` | 查询本人资料或修改 `username` |
| `POST /api/auth/password` | 提交 `current_password` 和新 `password`，撤销全部会话及未确认的邮箱更换 |
| `POST /api/auth/email`、`POST /api/auth/confirm-email` | 用 `current_password` 和新 `email` 申请换绑，使用新邮箱收到的 `token` 确认后撤销全部会话 |
| `POST /api/auth/logout` | 撤销当前会话 |
| `GET /api/admin/users` | 管理员查看账号列表 |
| `POST /api/admin/users` | 管理员用 `email`、`username` 和 `password` 创建普通用户 |

同源客户端由浏览器保存 `HttpOnly` 会话 Cookie。登录及其他写请求须携带 `X-TrainCloud-Request: 1`。新密码须为 9 至 128 个字符，会话有效期为 8 小时。通用部署默认启用 `Secure` Cookie，通过 HTTPS 访问。本地覆盖层允许在 `localhost` 的 HTTP 端口转发中使用会话。

网页、脚本与 Apifox 在登录、业务请求和退出时必须通过 `X-TrainCloud-Portal` 选择会话。`user` 使用 `traincloud_user_session`，`admin` 使用 `traincloud_admin_session`。原生下载链接使用 `?portal=user` 或 `?portal=admin`。缺少入口返回 422。下载时同时提供查询参数和请求头，两者须一致，否则返回 400。服务端只检查所选会话，缺失或失效返回 401。凭据正确但入口不匹配时登录返回 403，已有会话保持不变。

普通用户的实验、任务、指标、导出和上传产物复用按账号归属校验。管理员可查看所有实验。`/healthz` 继续供集群探针使用。

## 模型广场与数据广场

登录后从「模型广场」选择架构，再选择已有数据集或广场原始数据。点击「配置训练」只生成草稿。使用已有数据集时默认包含分词与模型准备、预训练两个阶段。选择广场语料会先登记原始版本，并增加数据准备阶段。模型准备通过 `config.architecture` 选架构，`config.shape` 设置 `n_layer`、`n_embd`、`n_head`、`n_positions`。默认微型配置为 2 层、128 维、4 个注意力头、256 个上下文位置、目标词表 2048，可按资源调整。

|架构|训练方式|
|---|---|
|nanoGPT 风格|用 Transformers GPT-2 配置进行因果语言建模，支持调节规模，原生 nanoGPT 检查点需要格式转换|
|BERT 因果解码器（`bert`）|BertLMHeadModel 预测下一词元，可用于指令微调、生成和 GRPO|
|BERT 双向编码器（`bert_mlm`）|BertForMaskedLM 根据左右上下文还原掩码词元，支持预训练、继续预训练和 MLM 评估|
|Llama|LlamaForCausalLM 使用旋转位置编码、RMSNorm 与门控前馈层，每头维度须为偶数|
|Qwen2（可由管理员添加）|Qwen2ForCausalLM 使用旋转位置编码、带偏置的 Q/K/V 投影与门控前馈层|

各架构均从所选数据集的训练分集构建 ByteLevel BPE 分词器，在预训练任务中随机初始化模型。已有数据集默认使用 text 字段，换列时两阶段应使用相同的文本字段和适配的序列长度。使用已训练权重可继续走原有资产和官方示例入口。

「数据广场」提供 Tiny Shakespeare 英文剧本片段、100 条英文加法问答和 366 条中文日历问答。可预览字段与样本，再点击「处理原始数据」，设置字段映射、首尾空白处理、去重、打乱、随机种子及分集比例。空值记录会被过滤。关闭打乱时按原始顺序划分训练、验证、测试集。提交后在「数据集」查看自己的处理结果。原始数据与整理后的数据集有独立的版本 ID。

内置语料在启用 WEBHDFS_ENABLED 后，首次处理时写入双副本 `/traincloud/gallery/<sha256>.jsonl`，之后复用，读取时校验 SHA-256。内置语料保留共享卷原件，未启用 HDFS 时从共享卷读取。训练阶段选择 HDFS 读取处理后的分集属于独立配置。

## 个人数据集上传

登录后打开「数据集 → 上传数据集」，或在创建实验时选择「上传或续传个人数据集」。可以新建数据集或从已有数据集「上传新版本」。云端按 4 MiB 分片写入个人 HDFS 目录。页面展示百分比、分片号、已传字节和 HDFS 已确认量。支持 UTF-8 JSONL、NDJSON 和 Parquet。协议上限为 1 TiB，JSONL 单行最大 16 MiB。实际容量还受集群剩余空间、双副本和合并临时空间限制。

上传时可暂停，刷新后可从「数据集 → 查看并续传」或两个上传入口找回记录。重新选择原文件后浏览器核对指纹，只补传未确认的片段。全部分片确认后无需重选文件，点「继续处理」可恢复合并。回读校验通过后自动登记为个人原始数据版本。Parquet 上传校验文件头尾及摘要，列映射和完整解码在数据准备任务执行。待处理的临时文件可点「放弃」清理。

客户端先请求 `GET /api/datasets/uploads`。`hdfs=true` 时所有个人文件走分片上传，调用 `POST /api/datasets` 返回 409。`hdfs=false` 时使用 `POST /api/datasets` 上传到共享卷，单文件最大 16 MiB。部署前按[集群说明](deploy/cluster/README.md#3-hdfs)初始化私有根目录。此部署假定 WebHDFS 只对可信服务开放。

## 广场管理

管理员登录 `/admin/gallery`，在模型广场和数据广场之间切换。新条目先保存为草稿，再点击上架并确认。编辑在线条目会立即生效，也可以先下架再修改。下架阻止新用户选用，已登记的个人数据版本和已提交任务不受影响。重启不会重置目录。

- **模型架构**可选择 GPT-2、BERT 因果解码、BERT 双向掩码、Llama 或 Qwen2 的实现，配置层数、隐藏维度、注意力头数、上下文长度与词表大小。相同实现可有多套独立配置。新模型实现需要在训练器中增加适配，不在管理页执行用户提供的代码。
- **原始数据集**填写名称、说明、语言和分类，选择 UTF-8 JSONL 或 NDJSON，每行一个对象，字段保持一致。单文件协议上限 1 TiB，单行上限 16 MiB。编辑时可保留原文件或上传新版本。实际可用大小取决于 HDFS 空间、配额和工作节点资源。
- **上传与续传**使用 HTTPS 或 localhost 打开管理页。保存时浏览器分块读取文件以计算指纹，按 4 MiB 顺序上传，显示当前分片、已传字节、HDFS 确认量和百分比。可暂停再继续。刷新、断网或重新登录后，在「广场管理 → 数据广场」找到本人的上传记录，点击「继续上传」并重新选择原文件。核对指纹需重新读取本地文件，网络只补传未确认的分片。放弃上传会清理本次临时分片。
- **合并与保存**全部分片确认后，服务端在 HDFS 内存放临时文件，通过 WebHDFS 流式合并并回读，验证各片摘要、整体 SHA-256 及 JSONL 结构。可关闭处理窗口，稍后点击「继续处理」保存，无需再选文件。新建数据集默认不上架。保存前不会变更已有条目。HDFS 故障时保留进度，不降级到共享卷。分片接口见[前后端交接](docs/frontend-backend-handoff.md#管理员维护广场)。
- **部署**需按 [HDFS 配置说明](deploy/cluster/README.md#3-hdfs) 准备目录、网络策略和开关。网络策略须允许 API 访问 WebHDFS。

## 官方测试示例

登录后，在「发起任务 → 单个任务」的输入下拉框中选择「官方示例」。第一次试用可选「继续预训练」配 Tiny Shakespeare 和 nanoGPT 风格的 GPT-2，或选「指令微调」配英文加法指令和 Micro BERT。先把训练总步数设为 2，使用标准容器即可检查任务、指标和模型产出。你也可以从「模型与检查点」或「数据集」打开「官方示例」，先登记资产再发起任务。

| 示例 | 内容 | 适用测试 |
| --- | --- | --- |
| nanoGPT 风格 · GPT-2 | 14,848 个参数，Hugging Face GPT-2 格式 | 继续预训练、指令微调、GRPO、评估与导出 |
| Micro BERT · 因果解码器 | 15,444 个参数，`BertLMHeadModel`，`is_decoder=true` | 同上，按从左到右的顺序预测下一个词元 |
| Micro BERT · 双向编码器 | 4,383 个参数，`BertForMaskedLM`，128 个上下文位置 | 掩码继续预训练、掩码评估与导出 |
| Tiny Shakespeare | 完整 1,115,394 字符，`text`，训练 / 验证 / 测试各 1,961 / 109 / 109 条 | 分词、因果语言建模、困惑度 |
| 英文加法指令 | 100 道不重复的个位数加法题，按 80 / 10 / 10 划分 | `prompt` 和 `completion` 用于指令微调、精确匹配评估，`target` 供 GRPO 精确匹配奖励使用，`text` 可直接分词 |

三款模型均附带用 Tiny Shakespeare 前 90% 内容训练 500 步的权重和字节级分词器。两款因果模型的上下文长度为 256。模型供验证流程使用，未针对数学或知识问答训练。要从随机权重开始，请先用「分词与模型」生成初始化配置。

另有六套固定版本的公共数据集。表中数字依次为训练、验证、测试行数。选择离线样本可以立即试跑。在「数据广场 → 官方数据集导入」可以打开同一来源的联网导入配置，修改后再提交。抽样方法、来源、许可和完整分集选择见[数据说明](docs/training-evaluation.md#官方数据与联网导入)。

| 离线数据集 | 行数 | 推荐试跑 |
| --- | --- | --- |
| TinyStories | 8 / 2 / 2 | nanoGPT 继续预训练，比较困惑度 |
| WikiText-2 | 6 / 2 / 2 | 双向 Micro BERT 掩码词元准确率 |
| 中文维基百科 | 5 / 2 / 2 | 用中文正文构建分词器和 BERT 双向模型 |
| GSM8K | 8 / 0 / 7 | 数学问答 SFT 或按最终数值评测 |
| MMLU | 5 / 3 / 8 | 英文高中地理选择题，默认测试集 |
| C-Eval | 5 / 9 / 0 | 中文初中数学选择题，默认带答案的验证集 |

在继续预训练和指令微调中选择「训练方式」，可使用全参数、LoRA 或 QLoRA。评估支持困惑度、掩码准确率、精确匹配、F1、BLEU、ROUGE、加权组合、管理员 Python 函数及三类基准。选择评测指标后再选择匹配的模型、数据与可选基线。见[训练与评测配置](docs/training-evaluation.md)。

语料来自 [nanoGPT 字符级示例](https://github.com/karpathy/nanoGPT/blob/master/data/shakespeare_char/prepare.py) 使用的 [char-rnn Tiny Shakespeare](https://github.com/karpathy/char-rnn/blob/6f9487a6fe5b420b7ca9afb0d7c078e37c1d1b4e/data/tinyshakespeare/input.txt)。本项目将后 10% 等分为验证和测试段，每段按最多 512 字符写入 JSONL。用项目训练环境执行 `python examples/build_official_models.py <原始input.txt路径>` 可校验语料并重新训练。运行服务直接读仓库中已打包的文件，无需访问外网或再次训练。

### 用两个数据集串联七阶段

1. 在「数据集 → 官方示例」登记英文加法指令。到「模型广场」选 GPT-2 架构，从数据广场选 Tiny Shakespeare 原始语料，打开预训练表单并切换到「全部七阶段」。
2. 前三阶段依次划分语料、构建分词器与模型配置、随机初始化并预训练。支持双机 CPU 训练和 HDFS 的集群可在预训练阶段选两个进程和 HDFS，每个节点都要满足填写的容器资源要求。
3. 从继续预训练开始，后四个阶段均选同一版英文加法指令，模型依次引用上一步产出。继续预训练读取 `text`，SFT 使用 `{prompt}` 模板，GRPO 直接使用 `prompt`，内置精确匹配奖励读取 `target`。提示词长度与生成长度之和须在模型上下文和部署限制内。
4. 评估选择测试集和精确匹配率，模板同样填写 `{prompt}`，参考答案字段填 `completion`。选择预训练阶段的输出作为基线，对比最终模型。核对输入版本、训练步数和资源后点「保存草稿队列」，进入队列确认依赖后点「执行队列」。任务完成后在评估详情下载含报告的模型包。

示例用于验证服务流程。可按训练目标替换数据、架构、奖励和指标。比较两个版本时，应使用相同的评估分集和生成设置。

## 资产和实验队列 API

独立任务提交后立即进入调度。队列中的任务先存为草稿，可以重复添加任意阶段，只有点击「执行队列」后才进入调度。草稿不占用训练配额，也不消耗模拟积分。启动时锁定整批任务。各队列与独立任务共享 Kubernetes 资源池。

### 用学习率网格创建一组实验

1. 在「发起任务」选「新建实验队列并加入」，填写名称。也可以在「任务与实验 → 实验队列」创建空队列，再点「添加任务」。
2. 选择预训练、Tiny Shakespeare 和 nanoGPT 风格模型。在「参数网格」点两次「添加搜索参数」，把学习率设成 `1e-4, 3e-4, 1e-3`，批大小设成 `1, 2`。预览 6 组参数与模拟费率后点击「加入队列」。还可组合梯度累积步数、权重衰减和随机种子，每批最多 32 项，可多次追加。
3. 在清单选中任务可复制、编辑或移除。每个任务都有自己的输入、配置、容器和虚拟结果。修改配置会保留该任务的引用关系。已被引用的任务需先解除下游引用才能移除。
4. 选中第 2 项，点「使用此结果」添加评估任务，将对比基线选为第 1 项的虚拟模型。「依赖图」会显示两条指向评估任务的箭头。也可以通过「添加任务 → 七阶段模板」向当前队列追加一组任务。
5. 设置并发上限，点「执行队列」。默认并发为 1，设置为 3 时最多同时准入 3 个任务。只要 1、2 两项成功并发布版本，评估就可参与调度，其他训练任务无需全部结束。实际并行数还受租户配额、Kueue 和节点资源限制。

### 创建与执行接口

| 操作 | API |
| --- | --- |
| 查询、命名资产及查看版本 | `GET /api/assets`，`GET` 或 `PATCH /api/assets/{id}` |
| 查看版本来源、生产任务的输入及下游任务 | `GET /api/asset-versions/{id}` |
| 查看一个模型系列的全部分支 | `GET /api/model-lineage?version_id={版本 ID}`，省略版本时默认显示最近更新的系列 |
| 按种类和格式直接分页查询版本 | `GET /api/asset-versions?kind=model&format=checkpoint&limit=100&offset=0` |
| 将检查点登记为命名模型 | `POST /api/asset-versions/{id}/promote`，传 `name` 新建模型资产，或传 `target_asset_id` 向自己的模型资产追加版本 |
| 下载模型版本、检查点权重包或评估报告 | `GET /api/asset-versions/{id}/download` |
| 上传数据或模型 | [个人分片上传](docs/frontend-backend-handoff.md#个人数据集上传)使用 `/api/datasets/uploads`。共享卷部署使用 `POST /api/datasets`，模型上传使用 `POST /api/models`。传 `collection_id` 可在本人现有资产下追加版本，结果包含 `asset_id` 与 `version_id` |
| 查看、提交独立任务 | `GET` 或 `POST /api/tasks`，`GET /api/tasks/{id}` |
| 查看各阶段的单节点资源容量 | `GET /api/container-capacity`，详见[容器配置](#容器配置) |
| 创建草稿队列 | `POST /api/experiments` 传 `name`，可附带 `tasks` 数组 |
| 追加一个任务或整批任务 | `POST /api/experiments/{id}/tasks` 传单项任务，`POST /api/experiments/{id}/batch` 传 `{"tasks":[...]}`。创建与批量追加均为原子操作，`{"task_index": i}` 引用本批次中靠前的任务，索引从 0 开始 |
| 修改或移除草稿 | `PUT` 或 `DELETE /api/experiments/{id}/tasks/{task_id}?revision=...`。修改传同阶段的完整任务 |
| 查看队列与图 | `GET /api/experiments`，`GET /api/experiments/{id}`。详情中 `position` 为展示位置，`input_tasks` 记录各槽位的上游任务 ID，`layer` 表示依赖深度 |
| 执行一次 | `POST /api/experiments/{id}/start`，例如 `{"max_parallelism": 3, "revision": 7}`。使用最近核对的队列版本，版本过期、队列为空或已启动返回 409 |
| 取消、重试和查看任务结果 | `/api/tasks/{id}/cancel`、`retry`、`metrics`、`observations`、`export` |
| 查询训练曲线与指标说明 | `/api/tasks/{id}/metrics/series`；支持选指标、步数区间、历史 attempt 和降采样，详见 [训练监测接口](docs/training-metrics-api.md) |

例如，用已登记的数据集和检查点权重提交一个指令微调任务。每个输入值都是版本 ID。`output_asset_id` 可选，用于把结果追加到一项已有资产。

```json
{
  "stage": "sft",
  "inputs": {
    "dataset": "替换为已处理的数据集版本 ID",
    "model": "替换为检查点版本 ID"
  },
  "config": {"steps": 20, "save_steps": 5}
}
```

- 同队列已有任务的虚拟结果用 `{"task_id": "上游任务 ID"}` 引用。创建后可查看 `virtual_output.task_id` 和 `format`，成功发布主产物后才有 `version_id`。编辑允许引用列表中更靠后的任务，循环依赖返回 422。上游失败或取消时只阻塞依赖分支。重试会重新检查受阻的后继任务。
- 使用 `resume_checkpoint_id` 完整续跑时，提交原训练阶段。服务端沿用原配置及已锁定的输入，检查点须位于原训练计划结束前。要改用新数据或新配置，可以用上例的 `inputs.model` 从该检查点的权重开始。
- 所有训练任务发布的检查点均保留独立快照。存储用量随保留版本增加，可通过 `save_steps` 控制保存频率。多阶段流水线通过 `POST /api/experiments` 传入 `tasks` 原子创建，与实验队列使用同一套任务、输入槽位和血缘模型。

通过本机工作台或 API 端口转发，可运行 `python tests/verify_asset_queue.py http://127.0.0.1:8080` 验证队列、运行中的检查点分叉、跨实验复用和评估。

版本列表及详情直接提供 `name`、`kind`、`source_stage`、`source_total_steps` 和 `can_full_resume`；模型提升保留 `metadata.promoted_from_version_id`，引用同一检查点快照。下载的模型包只包含权重、配置与 Tokenizer，完整训练状态恢复仍使用平台内的检查点 ID。实验列表统一由 `GET /api/experiments` 返回，包含 `task_count` 和 `succeeded_count`。具体字段、状态码与权限边界见 [前后端交接文档](docs/frontend-backend-handoff.md#资产与任务接口)。

### 容器配置

在「发起任务」选择阶段或续训检查点后，输入 CPU 整核数、内存和临时磁盘。后两项支持小数 GiB，提交时向上取整到 MiB。流水线可以分阶段设置。表单会根据任务大小填写建议值。手动改动后保留该阶段的三个输入，点击「使用推荐值」即可恢复自动估算。

| 输入 | 调度与执行 |
| --- | --- |
| CPU | 虚拟机上 1 核按 1 vCPU 计，不保证独占物理核心。自定义任务同时把 `OMP_NUM_THREADS` 设为申请的核数。 |
| 内存 | 容器使用的主机内存。GPU 部署中训练和评估仍按部署规则申请一个 GPU 额度，显存另计。 |
| 临时磁盘 | 对应 Kubernetes `ephemeral-storage`，包含容器可写层、缓存和日志。超限可能触发驱逐，实际计量取决于节点配置。共享卷上的模型、检查点和报告另计。 |

自定义任务将三项的请求和上限分别设为输入值。三项必须同时放进同一台节点，资源暂时被占用时允许排队。容量检查按节点标签、GPU 资源和可分配总量进行初筛，实际调度还要满足污点、存储和当前占用等条件。参见 [Kubernetes 容器资源管理](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)。

接口字段和估算方法见[任务容器配置](docs/frontend-backend-handoff.md#任务容器配置)。所有任务统一使用 `resources`（`cpu_cores`、`memory_mib`、`disk_mib`），缺省时按阶段默认值填充。

## 模型分支图

进入「模型与检查点」，从左侧选择系列。图从左向右展示模型配置、检查点和训练产物。点击检查点可查看保存内容、回到训练起点、发起训练或将快照提升为命名模型。切换到「资产列表」可重命名资产、追加版本和查看数据来源。

| 图中标记 | 含义 |
| --- | --- |
| 蓝色实线 | 从模型配置随机初始化 |
| 紫色实线 | 只加载父版本的权重，优化器和步数从头开始 |
| 绿色虚线 | 断点续训，恢复原训练状态与进度 |
| 橙色点线 | 为同一快照登记命名模型 |

空心圆表示检查点，方块表示模型。用鼠标拖动画布、缩放或搜索版本。选中节点后，左右方向键沿来源和后续版本移动，上下方向键切换相邻分支，Home 返回根节点，End 跳到当前分支末尾。分叉点和当前所选版本在长链折叠时保持可见。

在 Node.js 24 下运行 `npm --prefix web test` 验证布局。要在已部署的集群中生成真实演示系列，在项目 Conda 环境运行 `python tests/verify_model_lineage.py http://127.0.0.1:18089`。脚本使用登录账号创建微型七阶段流水线和两个训练分支，会占用 GPU 并保留生成的资产。详见[模型分支图接口](docs/frontend-backend-handoff.md#模型分支图)。

## 使用训练工作台

1. 新建实验并上传 JSONL 或 Parquet，或直接选择已登记资产版本。数据准备结果包含清洗统计、划分和样本预览。后续阶段通过显式 `inputs` 槽位引用前置阶段产出（`task_index` / `task_id`）或任意已登记数据版本。基础语言模型使用 `text`，指令训练使用 `prompt` 与 `completion`，GRPO 使用 `prompt` 和评分函数需要的附加字段。
2. 选择要运行的阶段。分词与模型准备阶段生成 GPT-2 配置、参数量及分词预检查报告，并缓存指定 `sequence_length` 的预训练样本。预训练在数据版本、文本字段和序列长度都匹配时读取缓存。已有模型可导入平台导出的 `tar.gz` 或同样结构的 Hugging Face safetensors 包，在 `inputs.model` 中引用返回的 `version_id` 或任意已登记模型/检查点版本。
3. 在阶段配置中设置训练步数 `steps`、检查点间隔 `save_steps`、`batch_size`、`sequence_length`、学习率和随机种子。GRPO 另可指定 `num_generations`、`max_prompt_length`、`max_completion_length`、`beta` 和奖励权重。训练版本、父模型和产物位置会显示于结果中。
4. 在任务页查看训练进度、损失、奖励、用量和作业日志。GRPO 会为每次执行保留最多 16 条实际生成样例及分项奖励，可在工作台展开查看。失败或取消后，可从最近一次完整检查点恢复，或创建新尝试。评估阶段完成后可下载模型和报告。

手动演示可以上传 [英文小样本](examples/english-micro.jsonl)，为数据准备保留 `text`、`prompt` 和 `completion`，分别映射到同名字段。管理员选择本地允许的 [长度奖励示例](examples/reward_length.py) 时，将上传后返回的插件 ID 填入 GRPO 配置中的 `rewards`。

```json
{
  "rewards": [
    {"type": "python", "plugin_id": "替换为上传返回的 ID", "parameters": {"target_characters": 24}, "weight": 1}
  ]
}
```

自定义插件可通过 `prompts`、`completions`、`completion_ids`、`trainer_state` 和数据的附加列访问本批次信息。`parameters` 来自阶段配置。每个插件按生成结果的顺序返回等长的有限数值列表。在禁用 Python 上传的部署中，使用 `{"rewards": [{"type": "unique_characters"}]}` 即可尝试内置奖励。

## 自动回归与集群验收

按 [Apifox 自动回归](docs/apifox.md#自动回归) 准备 PostgreSQL 和命令行依赖，在项目 Conda 环境执行 `python tests/functional/run.py`。已登录 Apifox 的成员可用 `python tests/functional/run.py --cloud` 直接执行团队场景。两种模式都启动隔离的后端服务，使用临时账号和收件箱，无需启动前端。

使用项目 Conda 环境运行 `python -m unittest discover -s tests -v` 验证作业配置。测试登录及权限时，在该环境安装 `httpx==0.28.1`，设置 `TRAINCLOUD_TEST_DATABASE_URL` 指向可创建临时 schema 的 PostgreSQL 测试库，再执行同一命令。

控制平面与控制器部署后，可通过本地端口转发和一个已创建的账号验证数据准备。验收客户端会在终端提示输入邮箱和密码。

```bash
kubectl -n traincloud port-forward svc/traincloud-api 8000:8000
# 在另一终端执行
python tests/verify_data_pipeline.py http://127.0.0.1:8000
```

GPU 七阶段集成检查覆盖分词缓存复用、训练日志与生成样例、模型导出、重新导入和再次评估。脚本使用小型英文合成数据。普通账号使用 `--builtin-reward`，验证 Python 奖励插件时使用启用该功能的部署和管理员账号，并设置 `SMOKE_PORTAL=admin`。启用 MLflow 的部署可追加 `--require-tracking`，核验每个阶段是否获得归档 ID。

```bash
python tests/verify_k8s_training.py http://127.0.0.1:8000 --builtin-reward
```

在配置了两个 GPU 调度额度的专用验收资源池中，可以追加 `--lifecycle`，检查双 GRPO 作业、第三个作业等待和接续、取消以及检查点恢复。脚本可以指定已有 Kubernetes context 和命名空间，自动创建临时本机端口转发，并保存流水线结果、节点、PVC、作业及调度事件。

```bash
KUBE_CONTEXT=my-gpu-cluster SMOKE_NAMESPACE=traincloud \
  bash deploy/smoke/verify-platform.sh --builtin-reward --lifecycle
```
