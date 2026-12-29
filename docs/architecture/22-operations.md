# 22　Kubernetes RBAC 与组件管控

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　管控与发布　·　2026-12-27　·　`573da03`

## 22.1　只读清单与受限操作分路

管理页先从 Kubernetes 和 Metrics API 读取节点、负载与实例。组件管控另有固定动作目录和数据库审计。API 在主节点运行，专用 ops 容器与 Flink、relay 同在 worker-02 的 live Pod。

![只读清单与受限操作分路](figures/22-1-operations.svg)

**为什么清单是 17 个 Pod。** 页面匹配 Redis 3 个、HDFS 10 个、Kafka 1 个、Flink 所在的 live 1 个、Kueue 1 个、PostgreSQL 1 个。总览中的 20 个还包括网页、API 和控制器。Flink、relay 和 ops 不能重复计入 Pod 总数。

**授权。** API 使用只读集群清单。专用服务账号的短期令牌只挂给 ops 容器。按角色的访问控制（RBAC）将 Pod 执行权限限于指定的缓存、名称服务与 Kafka 实例，并允许读取和修改 training 这条 LocalQueue。网页没有传入任意 Pod、命令或 SQL 的入口。

**两条执行路径。** PostgreSQL 巡检、固定表统计更新和投递暂停标志由 API 在数据库处理。其他操作进入持久队列，ops 领取后再次核对目标，完成后回写结果。

## 22.2　操作的前置条件与生效范围

管理员填写原因并确认目标，API 比较预期状态和实时读数，复用相同请求 ID 时还要比对请求内容。全局同一时间只允许一项排队或执行中的维护操作。

![操作的前置条件与生效范围](figures/22-2-operations.svg)

**区分两种暂停。** 暂停 Kafka 投递修改数据库的 stream_gate，默认 5 分钟，已取出的批次仍可能发完。Kueue 的 Hold 只暂停新准入，已准入作业继续运行，需要手动恢复。维护操作不会自动封锁新任务提交，切换前需安排无活动任务的窗口。

**采样和超时。** 常规采样周期 12 秒，Kafka JVM 查询间隔 90 秒。常规读数满 45 秒或 Kafka 满 160 秒视为过期。请求排队超过 45 秒会取消，运行中的请求自创建起超过 180 秒标为结果待核实。此时先查组件现状，不能从页面超时推断操作未执行。

**验证范围。** 历史管理页验收实际执行了 Redis 快照和 Flink 检查点，并巡检另外四项。该轮未直接进行生产切主、暂停准入或投递。HDFS 和 Redis 的故障演练在其他维护窗口完成。

## 核对依据

[操作入口](../../traincloud/operations.py) · [执行器](../../deploy/ops/agent.py) · [授权清单](../../deploy/ops/rbac.yaml) · [组件运维](../../deploy/ops/README.md)

---

上一节 [21 模型评估、导出与重载](21-evaluation.md)　·　[返回目录](README.md#技术目录)　·　下一节 [23 Kustomize、OCI 镜像与部署差异](23-kustomize.md)
