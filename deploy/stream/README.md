# 云端训练事件流

部署目标是已有 CPU 集群、PostgreSQL 和 [HDFS HA](../cluster/ha/README.md)。应用发布只更新 API、控制器和网页。这些基础设施需单独安装。Kafka 使用 worker-02 的 local-path 卷，保留 72 小时或每分区约 512 MiB，达到任一上限后按段清理。单节点 KRaft、单副本、集群内明文监听，NetworkPolicy 要求 CNI 实施隔离，不对外暴露。只给部署管理员该命名空间的写权限。

## S1 消息队列

在集群管理机的仓库根目录执行以下命令。使用支持 --release 8 的 JDK 编译，在 worker-02 的 /opt/traincloud/stream 放置构建目录生成的 flink-1.20.3 和三个 jar，文件归管理员并允许 UID 1000 只读。离线节点需提前导入 apache/kafka:3.9.1 和 apache/hadoop:3.4.2。

```sh
sh deploy/stream/build.sh
kubectl apply -f deploy/stream/kafka.yaml
s() { kubectl -n traincloud-stream "$@"; }
s rollout status statefulset/kafka
s exec kafka-0 -- /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --if-not-exists --topic traincloud.v1 --partitions 3 --replication-factor 1
sh deploy/stream/init-db.sh
```

安装脚本在数据库创建 tc_stream 受限角色和命名空间 Secret stream-db。已有 Secret 时沿用，勿将内容写入版本库。状态触发器和控制器都通过同一执行游标串行写入。日志和指标的字节位置与事件同事务提交。Kafka 键为 run_id:attempt，单发送者收到确认再标记 published。每个状态、指标、日志、用量、诊断、结束事件各有持久 ID。发送语义至少一次，按 ID 幂等落库。数据库记录随任务级联删除，需监控数据库容量，Kafka 清理不会删除这些记录。

## S2 Flink

```sh
kubectl -n traincloud-hdfs exec jn-0 -- hdfs dfs -mkdir -p /traincloud-flink
s create cm hadoop-client \
  --from-literal=core-site.xml="$(kubectl -n traincloud-hdfs get cm hadoop-ha -o jsonpath='{.data.core-site\.xml}')" \
  --from-literal=hdfs-site.xml="$(kubectl -n traincloud-hdfs get cm hadoop-ha -o jsonpath='{.data.hdfs-site\.xml}')" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f deploy/stream/flink.yaml
s rollout status deployment/live
s exec deploy/live -c flink -- curl -fsS http://127.0.0.1:8081/jobs
```

作业运行在单 JVM Flink MiniCluster，REST 只监听回环。按任务和执行次数做有状态计算，事件时间滑窗、告警和费用定义见[接口文档](../../docs/training-metrics-api.md)。每 15 秒提交 HDFS 检查点，进程内重试可用检查点恢复，整个 Pod 重建从 Kafka 保留的最早位置重放。用 /jobs/作业ID/checkpoints 检查完成数和失败数。更换 jar 后执行 `s rollout restart deploy/live`。HA 客户端配置变更时重新同步 hadoop-client 后再重启。

## S3 至 S5 应用启用及核验

```sh
kubectl -n traincloud patch cm traincloud-execution --type merge -p '{"data":{"STREAM_ENABLED":"true"}}'
# 若应用已发布，重启以读取环境变量
kubectl -n traincloud rollout restart deploy/traincloud-api deploy/traincloud-controller
s exec kafka-0 -- /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group traincloud-s2
```

在 relay 运行且没有账号写入或应用迁移时，用应用库管理员执行 [check-locks.sql](check-locks.sql)。发送进程使用双整数会话锁，账号与迁移使用单整数事务锁，两个锁空间必须独立。启动后在 Flink 容器内再运行一次规则测试，覆盖训练器带微秒和时区偏移的时间戳。

```sh
s exec deploy/live -c flink -- sh -c 'cd /opt/traincloud/stream && java -ea -cp "flink-1.20.3/lib/*:*" io.traincloud.RulesTest'
```

登录用户提交训练，用 [双机验收程序](../../tests/verify_distributed.py) 验证完整恢复与账单。用相同会话订阅任务流，收到事件后断开并用 Last-Event-ID 续读，确认不重复、结算吻合、其他普通用户访问为 404。检查日志和曲线、任务重试、排队零费用、异常与断线降级。数据库核查用以下查询。

```sql
SELECT count(*) FILTER (WHERE NOT published) AS pending,
       count(*) FILTER (WHERE published AND r.id IS NULL) AS waiting_flink
FROM stream_outbox o LEFT JOIN stream_result r USING(id);
```

若服务离线超出 Kafka 保留期，先暂停发布和采集，保留数据库备份。停掉 live，在独立的新主题与消费组按 ID 从 outbox 全量重放，已有结果由主键保护。检查等待数后恢复采集。切勿重置数据库序列。禁用时先关闭 STREAM_ENABLED 并滚动两个应用，再在数据库执行 `DROP TRIGGER IF EXISTS stream_status ON run`，保留表和卷。训练结算始终由原控制器完成。
