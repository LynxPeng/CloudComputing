# 固定 CPU 节点部署

维护云端服务器前，先核对[线上 NFS 参数与发布挂载](../../../docs/cloud-operations.md#集群配置与离线镜像)。下文介绍通用部署步骤。

控制面、网页和任务控制器运行在主节点。管理员预先将计算节点加入 K3s。每个就绪任务创建一个 Job，Kubernetes 从标签匹配的固定节点中选择一台。资源暂时不足时，任务显示 Pending 和调度原因，仍可取消。Job 的执行期限包含等待时间，默认四小时。任务结束后服务器仍由管理员管理。

## 准备集群

1. 按 `kubectl get nodes -L kubernetes.io/hostname` 的输出核对主节点名。清单默认使用 `traincloud-master`，若名称不同，修改清单中的主机名。只在专用计算节点上设置以下标签。可选的污点可阻止其他未声明容忍的工作负载进入。

   ```sh
   kubectl label nodes worker-01 worker-02 traincloud.io/worker=cpu
   kubectl taint nodes worker-01 worker-02 traincloud.io/worker=cpu:NoSchedule
   ```

2. 在 `traincloud` 命名空间预备数据库连接 Secret `traincloud-database`（含 `database-url`）、TLS Secret `traincloud-tls` 和产物 PVC `traincloud-artifacts`。默认要求所有节点可以共同读写该 PVC。若主节点使用本地 PVC，可在执行配置中同时指定 `ARTIFACT_NFS_SERVER` 和 `ARTIFACT_NFS_PATH`，让工作 Pod 通过内网挂载同一产物目录。各工作节点应具备 NFS 客户端，UID 10001 需要读写权限。数据库使用独立存储。

3. 在项目根目录构建镜像并导入对应节点的 K3s 运行时，或在清单中替换为可拉取的镜像地址。主节点需要控制面和网页镜像，计算节点需要 CPU 工作镜像。

   ```sh
   docker build -f containers/control-plane.Dockerfile -t traincloud/control-plane:static-cpu-v1 .
   docker build -f containers/web.Dockerfile -t traincloud/web:static-cpu-v1 .
   docker build -f containers/training-worker.Dockerfile --build-arg BASE_IMAGE=python:3.11-slim \
     --build-arg INSTALL_CPU_TORCH=true -t traincloud/training-worker:static-cpu-v1 .
   ```

## 应用与核验

主节点的 443 和 7443 提供相同的 HTTPS 服务。7080 只返回 308 重定向，保留路径和查询参数，目标端口为 7443。登录、上传和 API 调用请直接使用 HTTPS。80 的监听配置保持不变。额外的安全组规则只需应用于主节点。使用域名时，需确认 DNS 解析、备案状态和证书的域名覆盖范围。

安装了 Kueue、HDFS、事件流或 Redis 时，按 [cpu-cluster](../cpu-cluster/README.md) 渲染对应配置。使用 GitHub 发布时也要更新[主机接收程序及运行时清单](../../ci/README.md)。

```sh
kubectl apply --dry-run=server -k deploy/overlays/cpu-demo
kubectl apply -k deploy/overlays/cpu-demo
kubectl -n traincloud get deploy
kubectl get nodes -l traincloud.io/worker=cpu
kubectl -n traincloud get pods -l app.kubernetes.io/name=traincloud-worker -o wide
```

`TRAIN_DEVICE=cpu` 时，数据准备、导入、训练和评估均使用 `CPU_NODE_SELECTOR` 与 `CPU_TOLERATIONS`。节点由 Kubernetes 选择。未设置设备时沿用 GPU 部署规则。已有 Job 的 Pod 模板不会随部署更新，迁移前留下的未启动任务应核对后取消并重新提交。
