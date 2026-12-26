# CPU 云端集群的队列、双机训练与 HDFS

这里的清单对应一个主节点和两个专用 CPU 工作节点。先按 [CPU 部署说明](../overlays/cpu-demo/README.md) 设置节点、共享卷、镜像和平台服务。应用发布不安装这些集群资源。更新前确认集群上下文、工作负载、备份与镜像余量，线上差异见[运维交接](../../docs/cloud-operations.md)。

## 1. Kueue

云端使用 K3s v1.37.3 和 [Kueue v0.21.2](https://github.com/kubernetes-sigs/kueue/releases/tag/v0.21.2)。已有 Kueue 的集群先核对 v1beta2 CRD、Job 集成和准入策略。新集群可执行以下命令。

```sh
curl -fLsS https://github.com/kubernetes-sigs/kueue/releases/download/v0.21.2/manifests.yaml -o kueue.yaml
echo 'ae04f2b736de3dca279bcb34d15ef5109dfd45599f573975ca6d04bb2226e910  kueue.yaml' | sha256sum -c -
kubectl apply --server-side -f kueue.yaml
kubectl -n kueue-system rollout status deployment/kueue-controller-manager
kubectl apply -f deploy/cluster/queue.yaml
kubectl -n traincloud wait --for=condition=Active localqueue/training
```

离线安装时先导入主节点镜像 `registry.k8s.io/kueue/kueue:v0.21.2`，校验清单后将该镜像的拉取策略改为 IfNotPresent。Hadoop 镜像为 `apache/hadoop:3.4.2`，三节点均需导入。可在联网机器用 `crane pull --platform linux/amd64 IMAGE FILE.tar` 下载，传输后比对 SHA-256，再在目标机器执行 `k3s ctr images import FILE.tar`。

ClusterQueue 限定 traincloud 命名空间，BestEffortFIFO 允许暂时容纳不下的大任务后面的作业先运行。应用先锁定租户配额，再提交挂起的 Job，由 Kueue 准入和解挂。Kubernetes 负责具体节点放置，准入不保证所有 Pod 同时启动。变更资源总额时同步更新 execution.patch.json 中的 KUEUE_CAPACITY，防止单个请求永久超过队列上限。

## 2. 双机 CPU DDP

每个 Indexed Job 的两个 Pod 通过强制反亲和落到不同主机。需要可跨节点读写的执行目录、集群 DNS 与 Pod 间 TCP 通信。rank 0 原子发布本次尝试的会合地址，Gloo 使用 29500 和动态端口，等待超时会使任务失败。Trainer 在各节点分配数据并同步梯度，两个进程分别写随机状态，只有 rank 0 发布快照、指标、模型和结果。完整恢复沿用原节点数。DDP 在单个任务内工作，独立实验的并发规则不变。

## 3. HDFS

先按 [NameNode 高可用与迁移步骤](ha/README.md) 初始化双 NameNode、三 JournalNode、三 ZooKeeper 与双 DataNode。已有单 NameNode 需保留原卷并迁移共享编辑日志。确认一主一备及数据完整性后，再执行以下平台配置。

```sh
kubectl -n traincloud-hdfs exec jn-0 -- hdfs haadmin -getAllServiceState
kubectl apply -f deploy/cluster/ha/network.yaml
kubectl -n traincloud-hdfs exec jn-0 -- bash -ec 'hdfs dfs -mkdir -p /traincloud/datasets && hdfs dfs -chown traincloud /traincloud/datasets && hdfs dfs -chmod 700 /traincloud/datasets'
kubectl -n traincloud-hdfs exec jn-0 -- bash -ec 'hdfs dfs -mkdir -p /traincloud/gallery && hdfs dfs -chown traincloud /traincloud/gallery && hdfs dfs -chmod 700 /traincloud/gallery'
kubectl -n traincloud-hdfs exec jn-0 -- bash -ec 'hdfs dfs -mkdir -p /traincloud/private && hdfs dfs -chmod 1733 /traincloud/private && hdfs getconf -confKey dfs.permissions.enabled'
kubectl -n traincloud patch cm traincloud-execution --type merge --patch-file deploy/cluster/execution.patch.json
kubectl -n traincloud rollout restart deploy/traincloud-controller deploy/traincloud-api
```

已部署新版代码时重启读取配置。首次升级先更新配置，再发布应用即可。只安装部分功能时删去补丁中未安装项并核对现有配置。确认 NetworkPolicy 生效且 dfs.permissions.enabled 为 true。私有根目录归 HDFS 管理账号，1733 的粘滞位禁止删除其他账号的子目录，普通身份无法列出根目录。API 用当前租户的 tc 加无连字符账号 UUID 创建和检查 700 子目录，个人分片及原件均在该目录内。公共语料及处理后的训练分集沿用 traincloud 身份。

HDFS 使用集群内简单认证，身份由受信 API 与工作容器指定。禁止向公网或可运行任意代码的工作负载开放 WebHDFS。此配置没有独立的租户密钥，不适用于直接向用户开放 Hadoop 客户端的场景。

数据按资产版本 UUID、分集与 SHA-256 发布。rank 0 从只读的共享输入计算摘要，缺失时用临时文件上传后原子改名。各 rank 下载两份分集到本机临时目录并验证摘要，读取失败即报错。NFS 保留原始资产、检查点和模型。HDFS 缓存跨任务保留，目前需要运维定期核对无引用版本和中断上传的临时文件。

## 复测

从数据广场选用原始数据并执行数据准备任务。核对结果中的 source_storage 为 hdfs，source_sha256 与所选源版本一致。执行 `kubectl -n traincloud-hdfs exec jn-0 -- hdfs fsck /traincloud/gallery -files -blocks -locations` 查看双副本位置。重复处理同一原始版本不会新增 HDFS 公共文件。

使用有权登记官方示例的测试账号，在项目环境运行 `python tests/verify_distributed.py https://<平台地址>`。脚本会创建真实训练和恢复任务，占用配额并产生模拟账单。通过以下命令核对队列、节点与副本。

```sh
kubectl -n traincloud get workloads,jobs,pods -o wide
kubectl -n traincloud-hdfs exec jn-0 -- hdfs fsck /traincloud/datasets -files -blocks -locations
```

关闭功能前先停止新提交并等待在途作业结束，移除 ConfigMap 中对应开关后重启控制器和 API。保留 HDFS 卷和命名空间。仍有挂起 Job 时不要卸载 Kueue。
