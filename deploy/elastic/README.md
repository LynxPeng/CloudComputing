# 北京 CPU 弹性计算池

北京主节点运行网页、API、PostgreSQL、控制器和伸缩服务。管理员打开「集群管理 → 弹性计算池」，可查看等待数量、节点状态、空闲时间、含盘报价和最近事件。数据来自 /api/admin/cluster 的 pool 字段。状态过期时应检查伸缩服务。

## 调度与费用

- 每个就绪的独立任务创建一个 Kubernetes Job。请求按阶段分配，数据和模型准备为 400m CPU、1024 MiB，导入、训练及评估为 800m CPU、1792 MiB。容器数量随可并行任务数变化，同一任务的优化器保持在一个容器中。单次任务内存超限仍可能 OOM。
- 伸缩服务优先分配已有节点，扣除已调度和已指定主机的 Pod 请求。启动中的节点预留容量。空间不足时向北京区申请一台 4 核 8 GiB 按量 ECS，优先 ecs.c7a.xlarge，遇到指定缺货错误再询价 ecs.c8i.xlarge。最多两台。无公网 IP，直接访问 Hub 需要另配出口或内网镜像。
- 以人民币小时原价和成交价的较大值向上取整到厘，计入 40 GiB ESSD，预算包含申请中和待确认释放的实例。新增后合计超过 2 元/小时会拒绝任务并回传资源不足。优惠券不增加预算。此上限用于计算池申请准入，主节点及额外网络、存储等费用另计。询价或清单查询出错时暂停申请并报告错误。
- 从最后一个活动 Pod 结束开始计时，连续空闲 1800 秒后封锁调度并再次检查占用、身份和标签，再释放实例及系统盘。空闲期间仍计费。伸缩服务每约 10 秒协调一次。节点初始化超时 20 分钟。创建时另设 6 小时云端兜底释放时间，健康运行期间定期延后，控制面长期离线可能中断任务。
- 主机共享的训练产物目录与数据库分离。主节点本地盘仍是单点故障，尤其要为抢占式主节点另做备份。

## 本地无费用验证

在项目根目录使用项目 Conda 环境及 requirements-control.txt 运行下列测试。测试替代云 API，不申请实例。默认 WSL GPU 集群不持有云端实例角色。

```powershell
.\.conda\python.exe -m unittest discover -s tests -p test_elastic.py -v
wsl -d Ubuntu -u root -- k3s kubectl apply --dry-run=server -f deploy/elastic/scaler.yaml
wsl -d Ubuntu -u root -- k3s kubectl apply --dry-run=server -k deploy/elastic
```

## 云端部署与维护

本目录为北京环境的增量清单。迁移前准备 cpu-demo 的数据库、产物 PVC、TLS Secret 和离线镜像。按目标环境调整主机名、池标签、NFS 地址及实际 PVC 路径。确保 API、数据库和控制器仍在主节点。仅在一个控制面启用付费伸缩服务。

1. 主节点绑定专用 RAM 实例角色，允许 DescribePrice、DescribeInstances、限定计算规格和按量计费的 RunInstances，以及仅对本池标签的 ModifyInstanceAutoReleaseTime 和 DeleteInstance。显式保护主节点。伸缩服务通过 IMDSv2 读取临时凭据，限制普通 Pod 访问元数据。
2. 配置同 VPC 私网、安全组与 NFSv4。仅允许计算池必要的私网通信，包括 TCP 6443、10250、18180、2049 和 UDP 8472。只导出产物目录，映射至 UID/GID 10001。不要共享数据库目录。
3. 主机 /opt/traincloud/pool 下准备 src/traincloud（__init__.py、jobs.py、elastic.py、ecs_pool.py、pool_service.py）、sdk（匹配伸缩镜像 Python 的 requirements-elastic.txt 增量依赖）、state（10001 可写）、config 和 images。保留 state/leases.json，避免丢失付费实例登记。images 存放 k3s、nfs-client.tar（Ubuntu 离线 deb）、core.tar 和 worker.tar（K3s 核心及 CPU 工作镜像）。仅在内网提供缓存，禁止放入凭据。
4. 复制 agent.sh 到 config 目录，按下例替换 config/pool.json 的值。哈希来自 images 中对应文件的 sha256sum。K3s 加入令牌由服务临时生成。zone 与 switch 必须匹配，镜像应与离线 deb 和 CPU 架构兼容。

```json
{
  "master_id": "<主实例 ID>", "master": "<主机私网 IP>", "node": "traincloud-master",
  "role": "<RAM 角色名>", "region": "cn-beijing", "zone": "cn-beijing-i",
  "pool": "<与 ELASTIC_POOL 一致>", "namespace": "traincloud",
  "switch": "<vSwitch ID>", "group": "<安全组 ID>", "image": "<Ubuntu 24.04 x64 镜像 ID>",
  "hashes": {"K3S": "<k3s>", "NFS": "<nfs-client.tar>", "CORE": "<core.tar>", "WORKER": "<worker.tar>"}
}
```

5. 在目标主机预载清单指定版本的镜像。先部署 scaler.yaml，确认伸缩服务可用，再应用主应用清单。启用后已有待执行任务也可能触发计费。修改挂载的源码或配置后需要重启伸缩服务加载。

```sh
kubectl apply -f deploy/elastic/scaler.yaml
kubectl -n traincloud rollout status deployment/traincloud-scaler
kubectl apply -k deploy/elastic
kubectl -n traincloud logs deployment/traincloud-scaler -c scaler --tail=20
kubectl -n traincloud get configmap traincloud-pool-status -o jsonpath='{.data.status}'
kubectl get nodes
```

停止伸缩服务前先暂停新任务，核实 ECS 和管理页的计算实例均已清零。单独删除 K3s Node 对象无法终止 ECS 计费。
