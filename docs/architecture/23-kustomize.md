# 23　Kustomize、OCI 镜像与部署差异

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　管控与发布　·　2026-12-27　·　`573da03`

## 23.1　一套资源基础与四个部署入口

共用资源定义 API、任务控制器、Web 和基础设施读取权限。覆盖层选择镜像、执行设备、资源名、节点选择与网络入口。云端三机部署在 CPU 模板上追加现场配置和独立基础设施。

![一套资源基础与四个部署入口](figures/23-1-kustomize.svg)

**替换位置。** Web 与控制面镜像直接出现在 Deployment 中。数据处理与训练镜像由执行 ConfigMap 传给控制器，控制器再写进 Job。因此迁机既要核对已启动的服务镜像，也要核对下一次 Job 将使用的镜像名。

**云端实际值。** 两种工作镜像指向同一份离线 CPU 训练镜像。主节点使用带 ALTCHA 的控制面镜像。Kueue 与双机开关、NFS、HDFS、Redis 客户端和事件流均由现场配置补足，重新只应用基础模板会遗漏这些差异。

**通用部署验证。** 独立双节点 kind 在同一物理机验证过跨节点 NFSv4.1 读写、七阶段、导出重载和 GPU 等待接续。该证据不代表任意新集群已具备相同驱动、存储与调度能力。

## 23.2　运行时、代码与持久数据的生命周期

容器镜像提供解释器、框架和系统依赖。应用发布另行交付当前提交的 Python、SQL 与网页文件。模型和训练数据保留在卷中，应用版本变化不应替换这些卷。

![运行时、代码与持久数据的生命周期](figures/23-2-kustomize.svg)

**控制面。** 主节点运行 Web、API 和控制器。API 与控制器挂载按 Git SHA 命名的只读代码。Web 从主节点按版本划分的目录加载构建产物。运行中的任务继续引用旧版本代码。

**计算面。** 工作机预置 CPU PyTorch、Transformers、TRL、Datasets 和 PyArrow。控制器把本次代码版本挂进新任务的容器。已有 Job 的挂载不随应用更新而改变。更新依赖需要先验证并导入镜像，再匹配主机运行时清单。

**独立服务。** Kafka、Hadoop、Redis 的镜像以及 worker-02 上的 Flink 发行文件、业务 JAR 和 ops 脚本由基础设施维护。应用发布成功不说明它们已经同步升级。

## 核对依据

[共用基础](../../deploy/base/kustomization.yaml) · [云端模板](../../deploy/overlays/cpu-demo/kustomization.yaml) · [通用示例](../../deploy/overlays/cloud-example/kustomization.yaml) · [现场配置](../cloud-operations.md)

---

上一节 [22 Kubernetes RBAC 与组件管控](22-operations.md)　·　[返回目录](README.md#技术目录)　·　下一节 [24 GitHub Actions 与应用发布](24-release.md)
