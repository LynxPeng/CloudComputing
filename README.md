# TrainCloud

TrainCloud 将模型训练的七个阶段作为 Kubernetes 作业执行。用户选择模型、数据、训练参数和 GRPO 奖励配置，平台负责调度、状态、监控和产物管理。项目范围、里程碑与验收条件见 [实施方案](docs/implementation-plan.md) 和 [实施进度](docs/implementation-progress.md)。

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

在项目根目录构建四个镜像。控制平面读取 `DATABASE_URL` 连接 PostgreSQL，控制器根据任务依赖和状态创建原生 Kubernetes Job。

```bash
docker build -f containers/control-plane.Dockerfile -t traincloud/control-plane:dev .
docker build -f containers/data-worker.Dockerfile -t traincloud/data-worker:dev .
docker build -f containers/training-worker.Dockerfile -t traincloud/training-worker:dev .
docker build -f containers/web.Dockerfile -t traincloud/web:dev .
```

- **本地集群**使用 `deploy/overlays/local`，部署 API 和 PostgreSQL。先创建 `traincloud` 命名空间及其中的 `traincloud-database` Secret。Secret 包含 PostgreSQL `password` 和与其匹配的 `database-url`，后者指向 `traincloud-postgres:5432/traincloud`。为节点准备镜像后执行 `kubectl apply -k deploy/overlays/local`。
- **其他 Kubernetes 集群**可基于 `deploy/overlays/cloud-example` 配置控制平面、网页、数据与 GPU 工作镜像，提供连接已有 PostgreSQL 的 `traincloud-database` Secret，以及 `traincloud-artifacts` PVC。多节点上，该卷需能被服务和工作 Pod 共同读写，例如使用支持 `ReadWriteMany` 的存储类。节点需要 NVIDIA GPU 运行时和设备插件。通过 ConfigMap 设置目标集群实际的 `GPU_RESOURCE`、可选的 `RUNTIME_CLASS`、`GPU_NODE_SELECTOR`、`GPU_TOLERATIONS` 和 `WORKER_IMAGE_PULL_SECRETS`。云集群无需复制 WSL 的 NVIDIA DaemonSet。
- **实验跟踪**可使用 `deploy/overlays/local-tracking`，在本地部署独立的 MLflow 服务和持久卷。云部署可以在 ConfigMap 中指定已有的 `MLFLOW_TRACKING_URI`，并要求其为新实验提供代理产物存储，例如共享文件系统或 S3。
- 通过 `kubectl -n traincloud port-forward svc/traincloud-web 8080:8080` 在本机打开 `http://127.0.0.1:8080`。API 文档可单独用 `kubectl -n traincloud port-forward svc/traincloud-api 8000:8000` 后访问 `/docs`。这些入口以受信团队的私有访问为使用范围。

本地参考配置允许受信团队上传 Python 奖励插件。插件会在训练容器内实际运行，并与训练作业共享所挂载的产物卷。云集群的示例默认禁用上传 Python 代码。只有在用户和作业代码可信时，由部署管理员同时为 API 和训练作业启用 `ALLOW_PYTHON_REWARDS`。

### 迁移到另一套 Linux Kubernetes 集群

1. 将四个 OCI 镜像推送到目标节点可访问的镜像仓库。给各镜像使用固定版本标签或摘要。私有仓库需要为 API、控制器和 Web 的 Pod 配置 `imagePullSecrets`，并通过 `WORKER_IMAGE_PULL_SECRETS` 给动态创建的作业传递拉取凭证。
2. 从 `deploy/overlays/cloud-example` 创建目标环境覆盖层，填入镜像、GPU 资源名称和节点调度参数。为目标命名空间提供数据库 Secret 和共享 PVC。存储需允许容器用户和组 `10001` 读写，满足跨节点需求时选择支持 `ReadWriteMany` 的卷。
3. 用目标 kubeconfig 对覆盖层执行 `kubectl apply --dry-run=server -k <overlay>`，再执行实际部署。等控制面和工作台 Ready，并核对控制器 Pod 内的 `WORKER_IMAGE` 与 `TRAINING_IMAGE` 后，运行七阶段集成检查。在拥有两个可调度 GPU 额度的验收范围内追加 `--lifecycle`。记录节点、PVC、作业及镜像拉取事件，作为迁移结果。

## 使用训练工作台

1. 新建实验并上传 JSONL 或 Parquet。数据准备结果包含清洗统计、划分和样本预览。后续阶段可从上游自动取得数据，也可通过 `dataset_run_id` 选择另一份已经准备好的数据。基础语言模型使用 `text`，指令训练使用 `prompt` 与 `completion`，GRPO 使用 `prompt` 和评分函数需要的附加字段。
2. 选择要运行的阶段。分词与模型准备阶段生成 GPT-2 配置、参数量及分词预检查报告，并缓存指定 `sequence_length` 的预训练样本。预训练在数据版本、文本字段和序列长度都匹配时读取缓存。已有模型可导入平台导出的 `tar.gz` 或同样结构的 Hugging Face safetensors 包，将返回的 `model_asset_id` 填入所选阶段。`model_run_id` 可选择其它实验的模型结果。
3. 在阶段配置中设置训练步数 `steps`、检查点间隔 `save_steps`、`batch_size`、`sequence_length`、学习率和随机种子。GRPO 另可指定 `num_generations`、`max_prompt_length`、`max_completion_length`、`beta` 和奖励权重。训练版本、父模型和产物位置会显示于结果中。
4. 在任务页查看训练进度、损失、奖励、用量和作业日志。GRPO 会为每次执行保留最多 16 条实际生成样例及分项奖励，可在工作台展开查看。失败或取消后，可从最近一次完整检查点恢复，或创建新尝试。评估阶段完成后可下载模型和报告。

手动演示可以上传 [英文小样本](examples/english-micro.jsonl)，为数据准备保留 `text`、`prompt` 和 `completion`，分别映射到同名字段。选择本地允许的 [长度奖励示例](examples/reward_length.py) 时，将上传后返回的插件 ID 填入 GRPO 配置中的 `rewards`。

```json
{
  "rewards": [
    {"type": "python", "plugin_id": "替换为上传返回的 ID", "parameters": {"target_characters": 24}, "weight": 1}
  ]
}
```

自定义插件可通过 `prompts`、`completions`、`completion_ids`、`trainer_state` 和数据的附加列访问本批次信息。`parameters` 来自阶段配置。每个插件按生成结果的顺序返回等长的有限数值列表。在禁用 Python 上传的部署中，使用 `{"rewards": [{"type": "unique_characters"}]}` 即可尝试内置奖励。

使用项目 Conda 环境运行 `python -m unittest discover -s tests -v` 验证作业配置。也可在项目的 Python 开发容器中执行同一命令。

控制平面与控制器部署后，可以用下面的集成检查上传小数据集、启动 Kubernetes Job，并核对 API 返回的数据版本和划分统计。

```bash
kubectl -n traincloud exec -i deployment/traincloud-api -- python - < tests/verify_data_pipeline.py
```

GPU 七阶段集成检查覆盖分词缓存复用、训练日志与生成样例、模型导出、重新导入和再次评估。脚本使用小型英文合成数据。若集群禁用 Python 奖励上传，传入 `--builtin-reward`。启用 MLflow 的部署可追加 `--require-tracking`，核验每个阶段是否获得归档 ID。

```bash
kubectl -n traincloud exec -i deployment/traincloud-api -- python - < tests/verify_k8s_training.py
```

在配置了两个 GPU 调度额度的专用验收资源池中，可以追加 `--lifecycle`，检查双 GRPO 作业同时推进、第三个作业等待和接续、取消以及检查点恢复。

```bash
kubectl -n traincloud exec -i deployment/traincloud-api -- python - --lifecycle < tests/verify_k8s_training.py
```

从另一台部署机复测时，可以指定已有 Kubernetes context 和命名空间。脚本会保存流水线结果、节点、PVC、作业及调度事件，供部署验收复核。

```bash
KUBE_CONTEXT=my-gpu-cluster SMOKE_NAMESPACE=traincloud \
  bash deploy/smoke/verify-platform.sh --builtin-reward --lifecycle
```
