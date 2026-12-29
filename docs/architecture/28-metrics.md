# 28　Kubernetes Metrics API 与集群视图

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　观测与验收　·　2026-12-27　·　`573da03`

## 28.1　集群面板从哪里取得数据

管理员在一个页面查看全局资源和用量。API 汇总 Kubernetes 对象、Metrics API 样本和可选硬件快照。任务详情中的损失和梯度则由训练进程记录，两套指标使用不同的采集路径。

![集群面板从哪里取得数据](figures/28-1-metrics.svg)

**从身份到清单。** `GET /api/admin/cluster` 先检查管理员身份。API 的只读服务账号按 14 类资源分别取数，最多使用 6 个并行线程。每类最多取 20 页，每页 500 项。达到上限且仍有下一页时标明截断。页面只保留最近 15 条警告事件。

**如何合并。** 节点以名称关联实时样本，Pod 以命名空间和名称关联，再将容器用量相加。虚拟机与实例另按命名空间和名称关联。KubeVirt 属可选来源，三台 ECS 作为 Kubernetes 节点出现，不能据此推定集群内另有三台虚拟机。

**两个统计范围。** 运维清单可以读到系统与临时 Pod。前面部署全景的 20 个 Pod 只含项目常驻服务。核对计数时要先统一命名空间、状态和采样时刻。

## 28.2　容量、请求与实测值如何对照

一台工作节点标称 2 核，Kubernetes 报告可分配 1,650m。某个训练容器申请 1 核，与它当下消耗多少 CPU 是两个问题。调度、费用和性能诊断分别使用不同的数字。

![容量、请求与实测值如何对照](figures/28-2-metrics.svg)

**云端的三种读数。** worker-01 的 1,650m 是节点可分配总量，已经放置的其他 Pod 还要占用其中一部分。资源请求来自容器规格，实测消耗来自 Metrics API。平台按准入资源和工作时长结算，不按某一秒的 CPU 采样扣费。

**本机的两类 GPU 数字。** WSL 采集器每 15 秒上报一次整卡状态，超过 60 秒的硬件样本标为过期。设备插件提供调度额度。已申请数只统计该节点上尚未成功或失败的 Pod。

**读取不完整时。** 节点、Pod、Deployment 或 Service 清单不完整会使总体状态为 partial。可选来源另报未安装、无权限或暂不可用。总体为 ok 也要看各项来源和时间戳。缺失样本不能用于判定机器空闲。

## 核对依据

[集群采集](../../traincloud/infrastructure.py) · [管理端接口](../../traincloud/dashboard_api.py) · [只读授权](../../deploy/base/infrastructure-rbac.yaml) · [采集测试](../../tests/test_infrastructure.py) · [采集实测](../implementation-progress.md)

---

上一节 [27 MLflow 实验归档](27-mlflow.md)　·　[返回目录](README.md#技术目录)　·　下一节 [29 unittest、Vitest 与集成验收](29-verification.md)
