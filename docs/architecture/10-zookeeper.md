# 10　ZooKeeper、ZKFC 与 QJM

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　状态与存储　·　2026-12-27　·　`573da03`

## 10.1　选主与日志提交分属两组多数派

每个 NameNode Pod 都有自己的 ZKFC。两个控制器经 ZooKeeper 协调活动角色。元数据修改通过 Quorum Journal Manager（QJM）写入独立的 JournalNode 集合，备用端持续读取编辑日志。

![选主与日志提交分属两组多数派](figures/10-1-zookeeper.svg)

**选举与写入解决不同问题。** ZooKeeper 维护选举状态，ZKFC 监测本地 NameNode 并参与切换。Active 把目录变更写到至少 2 个 JournalNode 后才能取得多数派。Standby 跟随编辑日志以缩小接管差距。三个 ZooKeeper 成员不保存业务文件的数据块。

**为什么分散到三台主机。** 每台各放一个 ZooKeeper 和一个 JournalNode。单个成员离线时，对应集合仍可能满足多数派。自愿驱逐预算分别要求 ZooKeeper 和 JournalNode 至少保留 2 个、NameNode 和 DataNode 各至少保留 1 个。直接故障与强制删除不受此预算保证。

本集群的 Kafka 使用自己的 KRaft 控制器，不接入这三个 ZooKeeper 成员。

## 10.2　一次真实的 NameNode 接管

运维演练停止了 nn-0 的 NameNode 进程，保留主机和存储。独立工作 Pod 持续读取已有数据。下图以停止进程的时刻为零点，标出探测到新主和读回校验完成的时间。

![一次真实的 NameNode 接管](figures/10-2-zookeeper.svg)

**旧写入如何隔离。** ZKFC 先尝试平稳降级旧主，必要时由隔离脚本检查旧主的活动状态。若对方仍明确报告 Active，拒绝接管。允许切换后由 QJM 新写入纪元（epoch）隔离旧写入。现场没有主机断电隔离，网络分区情形下不能排除旧主短暂返回过期读取。

**演练验证了什么。** 工作 Pod 在 2.518 秒处完成旧文件校验，随后在新主写入并读回另一份文件。原进程重启成为 Standby，文件系统检查显示三个块各有两份副本。时间差包含探测间隔，只描述这次进程级演练。

12 月 27 日的查询再次显示 nn-0 为 Active。角色会随维护或故障改变。常规重启必须沿用原命名空间和已有卷，不能重复格式化或重置仲裁状态。

## 核对依据

[HA 配置](../../deploy/cluster/ha/config.yaml) · [最低可用数](../../deploy/cluster/ha/budgets.yaml) · [迁移与演练](../../deploy/cluster/ha/README.md) · [实测记录](../implementation-progress.md)

---

上一节 [09 Hadoop HDFS 分布式存储](09-hdfs.md)　·　[返回目录](README.md#技术目录)　·　下一节 [11 WebHDFS 与分片上传](11-webhdfs.md)
