# 管理员组件管控

入口为 /admin#components。页面展示平台固定部署的六个组件，按实际命名空间和 Pod 名匹配实例。更换拓扑时同步检查 traincloud/operations.py、agent.py 和 rbac.yaml 中的名称、数量与权限。只有平台管理员能读写这组接口。

|组件|数据来源|可执行操作|
|---|---|---|
|Redis|INFO、三个 Sentinel 的主节点判断和 CKQUORUM|后台保存 RDB 快照、由 Sentinel 执行计划切主|
|HDFS|两个 NameNode 的 JMX、在线 DataNode 与低冗余块数|haadmin 在 nn0、nn1 之间执行非强制切换|
|Kafka|traincloud.v1 的分区末尾偏移量、traincloud-s2 消费进度、数据库发件箱|暂停投递 5 分钟或提前恢复。已取出的批次仍可能完成|
|Flink|live Pod 内回环 REST、检查点统计、待分析事件|按作业配置创建检查点并查询触发结果|
|Kueue|training LocalQueue 和关联 ClusterQueue 名称|Hold 暂停新准入，已准入的任务继续运行。维护后手动恢复|
|PostgreSQL|当前数据库连接、容量、版本和恢复状态|ANALYZE 任务、用量和发件箱三张表|

每个组件支持主动巡检。Redis 和 HDFS 切换要求采集正常、实例就绪且没有已提交、待运行、运行中或取消中的任务。执行前重新核对主节点、冗余和任务状态，切换后再核对新主节点及冗余。操作不会封锁后续任务提交，计划切换前安排维护窗口。Kafka 暂停也受活动任务检查约束。暂停会影响 SSE 实时数据的新鲜度，未投递事件仍保存在 PostgreSQL。SSE 是应用连接，分布式训练由任务页管理。

## 安装或升级

在现有 CPU 演示集群完成 [Redis](../redis/README.md)、[HDFS HA](../cluster/ha/README.md)、Kueue 和[事件流](../stream/README.md)部署后执行。先确认没有运行中的训练。旧版事件流需要先按下述步骤初始化数据库和授权，再按事件流说明用新版 Bridge.java 重建并替换 worker-02 的 /opt/traincloud/stream/traincloud.jar，保留回退副本。确认该节点已有 live-patch.yaml 中的控制面镜像。

```sh
sh deploy/ops/init.sh
kubectl apply -f deploy/ops/rbac.yaml
s() { kubectl -n traincloud-stream "$@"; }
s create configmap tc-ops --from-file=deploy/ops/agent.py --dry-run=client -o yaml | kubectl apply -f -
s patch deployment live --type strategic --patch-file deploy/ops/live-patch.yaml
# 已经打过补丁且只更新脚本或 jar 时，执行 s rollout restart deployment/live
s rollout status deployment/live
s logs deployment/live -c ops --tail=20
```

ops 是 live 的独立容器，无入站服务。只有该容器挂载 tc-ops 的短期 API 令牌，允许访问指定 Pod 的 exec 子资源和指定 LocalQueue。脚本仅执行固定命令，调用者不能指定 Pod、脚本或 SQL。exec 权限对目标容器本身仍有较高权限，严格限制修改该命名空间、镜像及 ConfigMap 的人员。数据库密码在 traincloud-stream/ops-db，tc_ops 仅能读活动任务汇总、维护采样、领取操作及回写结果。首次安装与后续应用发布分开执行。未安装采集服务时外部组件不可操作，数据库仍可巡检。

## 核查与恢复

每 12 秒采集一次，Kafka 的 JVM 查询间隔为 90 秒。超过 45 秒或 Kafka 超过 160 秒视为过期。页面每 10 秒更新，操作中每 2 秒查询。正常时核查六项状态、巡检记录及新建检查点编号。操作由 PostgreSQL 全局串行化，排队超过 45 秒取消，执行超过 180 秒标记待核实。失联后先查真实角色和检查点，禁止盲目重发。审计表 ops_request 持久保留，页面显示最近 20 条。

停用前恢复投递、准入并等操作结束。必要时管理员可执行 kubectl -n traincloud patch localqueue training --type merge -p '{"spec":{"stopPolicy":"None"}}'。按事件流说明重新部署原 live 模板，确认 ops 容器和投射卷已移除，再删除 rbac.yaml 对应权限和 tc-ops ConfigMap。保留数据库审计记录及凭据供恢复使用。重新创建 Pod 会重放 Kafka 保留范围内的事件。
