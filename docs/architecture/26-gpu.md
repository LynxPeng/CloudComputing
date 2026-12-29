# 26　WSL2、CUDA 与 GPU 时间切片

[架构总览](README.md) · [技术目录](README.md#技术目录)　/　本机参考环境　·　2026-12-27　·　`573da03`

## 26.1　一张卡、两个额度与独立进程

本机参考部署在 WSL2 的单节点 K3s 运行。历史实测使用一张约 12 GiB 显存的 RTX 5070。NVIDIA 设备插件把一张卡公布为两个共享调度额度，训练 Job 各申请一个。

![一张卡、两个额度与独立进程](figures/26-1-gpu.svg)

**运行环境。** WSL 内的 K3s 使用 containerd 与 NVIDIA Container Toolkit。设备插件以 DaemonSet 部署到带本地 GPU 标签的节点，配置 timeSlicing、replicas=2 和资源重命名。控制器在 CUDA 工作 Pod 指定 nvidia 运行时和 `nvidia.com/gpu.shared`。

**额度的含义。** 两个训练进程共享物理设备，拥有不同的模型副本、优化器和文件目录。调度额度不保证各占一半算力或显存。配置上限和实测峰值共同决定哪些组合适合并发。

**观察范围。** 本机采集器把整卡显存、利用率和时间戳写入硬件快照。训练指标记录 PyTorch 进程分配器数据。驱动、其他进程和缓存会影响读数，过期或缺失值显示为未知。

## 26.2　双作业推进与第三个作业接续

这组实测用三个独立 GRPO 任务验证调度。A 与 B 在同一采样窗口都完成了多次优化器更新，C 处于资源等待。取消 A 后，B 保留原 Job UID，C 获得释放的额度。

![双作业推进与第三个作业接续](figures/26-2-gpu.svg)

**并发证据。** A 从第 20 步推进到 58，B 从第 21 步推进到 62，两者均观测到非零梯度。C 的 Pod 在同一窗口报告共享 GPU 资源不足。表中各列为事件顺序，列宽不表示运行时长。

**接续与恢复。** A 后来被取消，B 在原 Job 上继续至第 830 步，C 自动启动并完成 3 步。A 在第二次执行中读取第 450 步的完整检查点，首个新记录为第 451 步。控制器在观察期间重启，B 的 Job UID 未变。

**其他环境。** 本机还在独立双节点 kind 上验证了第三个任务等待和接续。两个本机环境共用一台物理主机。云端 CPU DDP 验证的是同一任务中两个进程的协作，并发验收须另做。

## 核对依据

[本机配置](../../deploy/overlays/local/kustomization.yaml) · [设备插件](../../deploy/local/nvidia-sharing.yaml) · [实机结果](../implementation-progress.md) · [GPU 验证](../../deploy/smoke/verify-gpu.sh)

---

上一节 [25 OpenAPI 与 Apifox 接口协作](25-openapi.md)　·　[返回目录](README.md#技术目录)　·　下一节 [27 MLflow 实验归档](27-mlflow.md)
