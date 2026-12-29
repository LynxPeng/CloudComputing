# 01　Kubernetes 与 K3s

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　集群与调度　·　2026-12-27　·　`573da03`

## 01.1　K3s 的主机与工作负载

云端使用阿里云 ECS 固定主机。K3s 提供 Kubernetes API，containerd 在节点上启动容器。主机之间走私网，平台提交 Job，服务器的开通、入群和退出由管理员负责。

![K3s 的主机与工作负载](figures/01-1-kubernetes.svg)

**为什么分开放置。** 主节点同时承担入口、事务和调度。资源波动大的导入、清洗、训练与评估指定 CPU 工作节点。工作节点带有 `traincloud.io/worker=cpu` 标签和同名 NoSchedule 污点。标签选择器限定候选节点，容忍项允许工作 Pod 进入候选集，具体落点由调度器决定。

| 对象 | 生存期与作用 | 本次部署 |
| --- | --- | --- |
| Deployment | 替换进程，维护服务副本 | 网页、API、控制器各 1 份 |
| StatefulSet | 稳定名称与卷关联 | PostgreSQL、HDFS、Redis、Kafka |
| Job | 跟随一次执行创建 | 单机 1 Pod，双机 2 Pod |

三台主机均为 K3s v1.37.3+k3s1。图中工作 Pod 为可能落点，核对时没有在途训练。作业结束只释放容器占用的资源，ECS 仍然保留。

## 01.2　一个 Job 对应几份计算

控制器把一个阶段的一次执行映射到一个 Kubernetes Job。双机时，Job 的完成索引决定进程编号，两个 Pod 必须落在不同主机。两个独立训练任务则各有自己的 Job 和优化器。

![一个 Job 对应几份计算](figures/01-2-kubernetes.svg)

**挂载和权限随作业生成。** 控制器把版本路径、阶段配置和恢复点写进本次执行的请求清单。工作容器以非 root 身份启动，不自动挂载 Kubernetes 服务账号令牌，只读取被选中的输入，写入本次执行目录。训练任务没有创建或删除其他任务的职责。

**作业的停止条件。** 模板指定 `restartPolicy=Never` 和 `backoffLimit=0`。Kueue 解挂后 Job 的执行期限开始计时，默认 14,400 秒，包含此后的调度等待。失败后的平台重试使用新的 attempt 与目录。不能把同一 Job 下观察到的 Pod 变化直接换算成新的平台执行次数。

预训练、继续预训练和指令微调支持双机。单机和双机都可选 HDFS。

## 01.3　五个命名空间之间的访问关系

云端把平台、队列、存储、缓存和流计算分成五个命名空间。普通用户共享应用命名空间，归属由账号与资产版本确定。图中箭头表示发起访问的一方，工作 Pod 不直接读取平台账本。

![五个命名空间之间的访问关系](figures/01-3-kubernetes.svg)

**三条不同的访问路径。** API 经过 Sentinel 找到 Redis 主实例。API 与带有访问标签的工作 Pod 可以访问 WebHDFS，Flink 使用单独的 Hadoop 客户端和相应的 HDFS 端口。relay 从平台数据库取待投递行，Flink 写回结果，ops 保存管控读数。

**队列关系。** Kueue 管理器通过 Kubernetes 对象观察 Job 与 Workload。任务控制器创建挂起的 Job，使用标签指定 training 队列。图中的虚线表示控制对象关系。业务 API 不调用一个额外的 Kueue HTTP 服务。

**隔离条件。** 图中突出业务所需通道，未列节点系统通信和 DNS。HDFS、Redis 与流服务各有入口策略，实际隔离依赖集群网络实现。工作容器访问产物还需要主机层的 NFS。

## 01.4　丢失一台主机会影响哪些服务

三个节点为多数组件提供了分散放置的机会。入口、账本、共享目录和事件流仍有单机依赖。图中每列独立假设一台主机完全离线，另外两台之间通信正常，主备角色按本次快照计算。

![丢失一台主机会影响哪些服务](figures/01-4-kubernetes.svg)

**主节点离线。** 唯一的 K3s server、Web、API、任务控制器、数据库与 NFS 同时受影响。HDFS 还有一个 NameNode、两个 JournalNode 和两个 ZooKeeper 成员。即使名称服务接管成功，用户仍无法经原入口提交或下载。

**一台工作机离线。** 两种情况下都只剩一个 DataNode，已有双副本块可能还有一份。强制主机反亲和使新的双机训练无法满足放置条件。失去 worker-01 要等待 Redis 选主，失去 worker-02 还会同时中断单实例 Kafka 与 live 作业。

**如何使用这张图。** 绿色只表示所列实例仍在，黄色表示降级或需要切换。不同组件之间还有上游依赖。进程切主演练测得的接管时间，不能用于估计整机故障的恢复时长。

## 核对依据

[云端拓扑](../cloud-operations.md) · [CPU 部署](../../deploy/overlays/cpu-demo/README.md) · [任务模板](../../traincloud/jobs.py) · [HDFS 网络策略](../../deploy/cluster/ha/network.yaml)

---

上一节 [00 TrainCloud 技术架构](README.md)　·　[返回目录](README.md#技术目录)　·　下一节 [02 任务控制器与实验队列](02-controller.md)
