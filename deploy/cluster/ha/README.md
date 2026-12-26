# HDFS NameNode 高可用运维

[Hadoop 3.4.2 的 QJM 方案](https://hadoop.apache.org/docs/r3.4.2/hadoop-project-dist/hadoop-hdfs/HDFSHighAvailabilityWithQJM.html)在此集群使用逻辑地址 `hdfs://traincloud`。nn-0 和 nn-1 分别位于主机 traincloud-master 与 worker-02。每个 Pod 内有一个 NameNode 和一个 ZKFC。三台主机上各有一个独立 JournalNode 和一个 ZooKeeper 3.8.4 成员，均使用已导入的 Hadoop 镜像。DataNode 和客户端通过同一份 HA 配置解析地址。

JournalNode 多数派和写入 epoch 保证单写者。ZKFC 使用 ZooKeeper 选主，先尝试要求原主降级，失败后通过 fence.sh 检查原主的 /isActive。若对方仍明确返回 Active，脚本拒绝接管。对方已降级或无法连接时，依靠 QJM 的新 epoch 隔离旧写入。当前没有主机断电隔离机制，网络分区下旧主可能短暂返回过期读取。平台对训练数据做 SHA-256 校验。

## 安装和单机迁移

以下命令从仓库根目录执行。先核对 kubectl 上下文、节点名、集群域名、local-path、Pod 互通及镜像。共有 10 个 PVC。检查实际可用磁盘，local-path 的声明容量不能作为硬限额。调整节点名需同步修改 init.yaml 和 hdfs.yaml。不要整体应用 ha 目录，其中含一次性资源。

```sh
set -eu
h() { kubectl -n traincloud-hdfs "$@"; }
kubectl apply -f deploy/cluster/ha/network.yaml
h apply -f deploy/cluster/ha/config.yaml
h apply -f deploy/cluster/ha/quorum.yaml
h rollout status sts/zk
h rollout status sts/jn
for z in zk-0 zk-1 zk-2; do
  h exec "$z" -- bash -c 'exec 3<>/dev/tcp/127.0.0.1/2181; printf srvr >&3; cat <&3 | grep Mode'
done
```

确认一个 leader 和两个 follower。首次全新安装与原位迁移二选一，所有初始化命令都只执行一次。

### 原位迁移

先停止接收 HDFS 任务。在使用 ConfigMap 开关的云端可临时执行 `kubectl -n traincloud set env deployment/traincloud-api WEBHDFS_ENABLED=false` 并等待 API 就绪。确认数据库没有未结束的 HDFS 任务，保留旧配置，记录 clusterID、namespaceID、blockpoolID 和已知文件摘要。保存元数据后停止旧服务。

```sh
h exec nn-0 -- hdfs dfsadmin -safemode enter
h exec nn-0 -- hdfs dfsadmin -saveNamespace
h scale sts nn dn --replicas=0
h wait --for=delete pod/nn-0 pod/dn-0 pod/dn-1 --timeout=120s
h get pvc data-nn-0
```

在原主节点备份整个 data-nn-0 卷下的 name 目录并验证压缩包可读。保留全部 DataNode 卷。确认备份后执行下列命令，将现有编辑记录复制到空的 JournalNode。遇到已初始化提示时停止并核对状态，不能强制覆盖。

```sh
h create -f deploy/cluster/ha/init.yaml
h wait --for=condition=Ready pod/ha-init --timeout=90s
h exec ha-init -- test -s /data/name/current/VERSION
h exec ha-init -- hdfs namenode -initializeSharedEdits -nonInteractive
```

### 全新空集群

仅在没有旧数据、没有旧卷且确认新建命名空间时执行本段。已有数据时禁止 format。

```sh
h create -f deploy/cluster/ha/new-pvc.yaml
h create -f deploy/cluster/ha/init.yaml
h wait --for=condition=Ready pod/ha-init --timeout=90s
h exec ha-init -- bash -ec 'test ! -e /data/name && hdfs namenode -format -nonInteractive'
```

### 两种安装共同的启动步骤

```sh
h exec ha-init -- hdfs zkfc -formatZK -nonInteractive
h delete pod ha-init --wait
h apply -f deploy/cluster/hdfs.yaml
h apply -f deploy/cluster/ha/budgets.yaml
h rollout status sts/nn
h rollout status sts/dn
h exec jn-0 -- hdfs haadmin -getAllServiceState
h exec jn-0 -- hdfs dfsadmin -report
h exec jn-0 -- hdfs fsck / -files -blocks -locations
```

nn-1 只在没有 name 目录时 bootstrapStandby。重启不重复格式化。若引导中断，先保存现场和检查 peer、JournalNode、VERSION，不能删除原主目录重试。核对原文件摘要、命名空间标识及副本。完成平台双端点客户端部署后，用 `kubectl -n traincloud set env deployment/traincloud-api WEBHDFS_ENABLED-` 去掉临时覆盖，并检查原 ConfigMap 开关和 API 就绪状态。

## 故障演练

确认两个 NameNode 和两个 ZKFC 就绪、两个数据副本健康、仲裁成员全部在线、没有其他用户在运行 HDFS 任务。演练 Job 只带访问 WebHDFS 的网络标签，没有 Kubernetes API 凭据。以下探针会创建独立的随机测试目录。

```sh
kubectl -n traincloud create configmap ha-drill --from-file=traincloud/hdfs.py --from-file=tests/verify_hdfs_ha.py --from-literal=empty=
kubectl -n traincloud create -f deploy/cluster/ha/drill.yaml
kubectl -n traincloud logs -f job/ha-drill
```

在第二个终端用 haadmin 确认角色。等待探针输出成功读取，以下示例仅在 nn-0 为 Active 且 nn-1 已就绪时停止 nn-0 的 NameNode 进程，Kubernetes 会重启该容器。无需人工切换角色。

```sh
kubectl -n traincloud-hdfs exec nn-0 -c hadoop -- bash -ec 'test "$(cat /proc/1/comm)" = java; curl -fsS localhost:9870/isActive >/dev/null; kill -TERM 1'
kubectl -n traincloud-hdfs logs nn-1 -c zkfc --tail=20
kubectl -n traincloud-hdfs exec jn-0 -- hdfs haadmin -getAllServiceState
```

确认旧主恢复为 Standby、探针输出 PASS，核对切换前后的两份文件、SHA-256 和 fsck。归档日志后清理 ha-drill Job、ConfigMap 和本次探针打印的专属目录。常规更新先改备端，每次确认角色与仲裁健康再继续。PodDisruptionBudget 约束自愿驱逐，直接删除 Pod、节点掉电与 StatefulSet 更新需单独评估。配置通过 subPath 挂载，修改 ConfigMap 后需逐个重启相关服务。

## 恢复边界

在新集群接收写入前可停止 HA 服务，使用旧清单、原数据卷和已验证的冷备恢复。开始写入后禁止用旧快照直接覆盖，应优先恢复 JournalNode 和 ZooKeeper 多数派，再从最新可用 NameNode 重建备用端。失去多数派时不可强制选主。HA 不替代独立备份。此配置没有涵盖 K3s 控制面、NFS、PostgreSQL 或整台主机故障下的平台可用性。
