# 扩展 CPU 集群的应用清单

本目录复用 [cpu-demo](../cpu-demo/README.md) 的固定节点、TLS 和工作镜像配置。通过 [execution.yaml](execution.yaml) 设置队列、双机 CPU、HDFS 与事件流，使用 [cache.yaml](cache.yaml) 为 API 挂载 Redis 客户端。应用时一次渲染清单。

## 安装顺序

1. 先按基础 CPU 部署要求准备节点、共享卷、空数据库和 Secret。用相同版本的控制面初始化数据库，创建管理员。已运行的集群先确认没有在途任务，保留数据库与产物的配套备份。
2. 按[集群说明](../../cluster/README.md)准备 Kueue 和 HDFS，核对 `KUEUE_CAPACITY` 与 ClusterQueue 实际配额。按[事件流说明](../../stream/README.md)安装消息队列、数据库触发器与 Flink。按 [Redis 说明](../../redis/README.md)准备 Sentinel、`traincloud-cache` Secret 和 `redis-py-741` ConfigMap。
3. 按实际安装范围选择配置。未启用缓存时从 `kustomization.yaml` 去掉 `cache.yaml`。未安装事件流或 HDFS 时，去掉对应的 `STREAM_ENABLED` 或 `WEBHDFS_ENABLED`。未启用 Kueue 时同时去掉 `KUEUE_QUEUE` 和 `KUEUE_CAPACITY`。仅单机训练时去掉 `DISTRIBUTED_CPU`。使用节点本地 PVC 时还需在执行配置中填写现有 NFS 地址和路径。
4. 核对部署镜像和节点名称。在集群管理机从仓库根目录执行以下命令。首次部署后，只有 ConfigMap 变化时才需要额外重启 API 和控制器读取新开关。

```sh
kubectl kustomize deploy/overlays/cpu-cluster
kubectl apply --dry-run=server -k deploy/overlays/cpu-cluster
kubectl apply -k deploy/overlays/cpu-cluster
kubectl -n traincloud rollout status deployment/traincloud-api
kubectl -n traincloud rollout status deployment/traincloud-controller
```

使用 [GitHub 发布流程](../../ci/README.md)的集群，重新应用基础清单前核对现有主机挂载与运行时差异，完成后重新发布当前版本。可选的[组件管控](../../ops/README.md)由 `deploy/ops` 独立管理。此清单只部署应用，不安装基础设施或重建存储。
