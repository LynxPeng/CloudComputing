# Redis 共享缓存和故障切换

面向三台固定 CPU 节点的可选部署。应用发布不会自动创建 Redis、Sentinel、Secret 或客户端依赖。每个节点各有一个 Redis 7.4.12 和一个 Sentinel，三组实例通过反亲和分散，单组使用独立的 1 GiB PVC。Sentinel 通过 Pod 固定 DNS 识别成员，投票门槛为 2。缓存最大 64 MiB，使用 allkeys-lru 淘汰。数据和 Sentinel 的可写配置保存在卷上，容器重新启动时沿用选主状态。PDB 约束自愿驱逐时至少保留两组。

## 数据边界

| 用途 | Redis 记录 | 无法访问或键被淘汰时 |
| --- | --- | --- |
| 节点容量与集群状态 | 10 秒共享视图，容量只存标签和可分配资源 | 短时本机缓存或 Kubernetes API |
| 曲线 | 60 秒，按租户、任务、执行、文件大小、修改时间和查询参数区分 | 重新读取 JSONL |
| SSE | 8 秒，按可见范围、任务、执行次数与事件游标缓存非空有序前缀 | PostgreSQL 已处理事件，遇缺口停止 |
| 登录 | 达到 8 次后拒绝至原有 60 秒窗口结束 | PostgreSQL 原子计数 |
| 验证码与退出 | 已消费 nonce 至挑战过期，注销标记最长 8 小时 | PostgreSQL 唯一约束、会话和启用状态 |

仅缓存拒绝结果。密码、Cookie 原文、有效会话授权、配额预留、最终账单和训练状态由原有系统管理。Redis 键使用摘要，数据值可能含任务日志和监控数据。限制 namespace 写入、节点与卷访问，跨不可信网络部署应启用 TLS。每条缓存最多 512 KiB。Redis 连续失败后分别等待 1、2、4、8 秒再探测，每个 API 进程只有一个探测请求。离线部署可不配置 REDIS_SENTINELS。

## 部署

从仓库根目录执行。需要已有 traincloud 命名空间、三个可用节点、local-path 和实现 NetworkPolicy 的 CNI。节点预置 redis:7.4.12-alpine，或允许从镜像仓库拉取。先备份现有配置。仅首次安装运行 init.sh，脚本生成内部凭据和受限客户端凭据，遇到已有 Secret 会中止。已有卷的密码不能通过单独重建 Secret 轮换。

```sh
sh deploy/redis/init.sh
kubectl apply -f deploy/redis/cluster.yaml
r() { kubectl -n traincloud-redis "$@"; }
r rollout status statefulset/cache
r get pods -o wide
r exec cache-0 -c sentinel -- sh -ec 'REDISCLI_AUTH="$INTERNAL" redis-cli -p 26379 sentinel ckquorum traincloud'
```

API 使用可选 redis-py 7.4.1。云端控制面 Python 版本为 3.11.18，最低要求 3.11.3。以下命令将已校验的纯 Python wheel 挂到 API 的 PYTHONPATH，工作 Pod 不会继承该密码。若已有自定义 PYTHONPATH，合并路径后再应用补丁。

```sh
python -m pip download --only-binary=:all: --no-deps --require-hashes -r deploy/redis/requirements.txt -d .smoke-results/redis
kubectl -n traincloud create configmap redis-py-741 --from-file=redis.whl=.smoke-results/redis/redis-7.4.1-py3-none-any.whl --dry-run=client -o yaml | kubectl apply -f -
kubectl -n traincloud patch deployment traincloud-api --type=strategic --patch-file deploy/redis/client.yaml
kubectl -n traincloud rollout status deployment/traincloud-api
kubectl -n traincloud exec -i deploy/traincloud-api -- python - < deploy/redis/check.py
```

新集群应用发布完成后再运行 check.py。正常结果包括跨客户端命中、越权键拒绝、无可用 Sentinel 时回源和过期验证。重新部署 CPU overlay 时检查 client.yaml 补丁。应用只需读取 tc:v1:* 以及 Sentinel 主节点地址。独立 Redis 命名空间的网络入口只允许自身实例和 traincloud 的 API Pod。

## 故障与恢复

- Sentinel 超过 5 秒收不到主节点响应时开始判障。主节点至少需要 1 个正常副本才接受写入，允许最大复制延迟 5 秒。客户端每 2 秒按需刷新拓扑，遇到故障时回源。恢复后检查三个 Sentinel 对主节点的判断一致、新主有两个副本、旧主的 master_link_status 为 up。
- RDB 采用 300 秒内至少 100 次变更的策略，AOF 每秒刷盘。Redis 异步复制和快照可能丢失最近的缓存写入。登录限流、撤销和验证码防重放始终保留 PostgreSQL 校验。Redis 完全不可用时 API 可以回源，PostgreSQL 故障不在此机制的保护范围内。
- 本集群 CPU 余量用于整核运行训练。Redis 和 Sentinel 的 CPU 请求设为 0，限制分别为 500m、250m，内存请求分别为 80 MiB 和 24 MiB。持续高负载部署应预留 CPU 并重新校准 Kueue 容量。检查 PVC 剩余空间、复制延迟、AOF 写入状态和 Redis unavailable 日志。
- 需要绕过缓存时，在应用部署上移除 REDIS_SENTINELS 环境变量并滚动更新 API，保留现有 Secret 和卷。不要在已有数据卷上重新初始化拓扑。
- 参阅 [Redis Sentinel 官方指南](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)及[持久化说明](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)。
