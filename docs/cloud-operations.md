# 云端服务器运维交接

## 分卷接收程序升级（2027-01-02）

北京主节点已安装本次 [receive.py](../deploy/ci/receive.py)，核对 SHA-256、root 所有权与 0644 权限。旧应用修订为 `76c83a9`，切换前 34 个任务均已成功，无未结算预留和活动 Job。下文单卷 `tc-code-<SHA>` 为旧部署记录。新版分开挂载源码和 API 示例，见[分卷发布与首次升级](../deploy/ci/README.md#分卷发布与首次升级)。

主节点备份目录为 `/var/backups/traincloud/20270102-1714-76c83a9/`，权限 0700。接收程序旧副本为 `receiver.old`，三个原 Pod 模板为 `api.json`、`controller.json`、`web.json`，已通过服务端 dry-run。另存原代码卷、网页、RUNTIME、数据库逻辑备份、共享产物、HDFS 文件与权限清单，恢复前在目录内执行 `sha256sum -c SHA256SUMS`。备份与服务同机。回退前暂停提交并排空任务，按网页、控制器、API 的次序恢复各自的 `/spec/template` 并核对旧修订及健康检查。接收程序可独立回退，旧副本无法接收合计超过 900,000 字节的代码及示例。切勿用整个旧部署清单覆盖 TLS、Secret 或持久卷。

## 北京主节点数据库切换（2026-12-29）

已在主节点建立仅管理员可读的备份，位于 `/var/backups/traincloud/20261229-2345-573da038/`。其中 `db.dump` 是旧库逻辑备份，`artifacts.tar` 对应共享目录，`hdfs-files.tar` 与 `hdfs.ls` 分别保存 HDFS 训练文件及其归属权限。已核验摘要、共享目录内容和 HDFS 文件大小。恢复时按清单还原 HDFS 权限。凭据继续由现有 Secret 提供。备份与服务同机，不能防止整机或磁盘丢失。

已用 PostgreSQL 17 在隔离库还原旧库，新库用仓库中的三份 SQL 从空库建表。一次性导入在服务器上执行，逐行核对 25 张表、两条序列及资产归属，再向独立目标库复制数据并核对全表摘要。旧队列以创建时间标记启动，并发上限为 1。旧上传登记已有对应资产和版本。旧字段与停用表保存在旧库和备份中。已单独安装跳过草稿的流触发器，恢复流处理和组件管控的对象权限。

一条旧数据准备任务没有资源配置和账单。按 Job UID 查到原容器请求 400m CPU 和 1 GiB 内存，CPU 上限为 1 核，未指定临时盘。新版要求整核和正整数磁盘，导入时按旧版默认值填写 1 核、1 GiB 内存、2 GiB 临时盘。这些值只用于满足配置格式，历史用量以原 Job 为准，未补计费用。

切换时先停止旧 API 和控制器，核实无在途写入，再以停写快照校验新库，将旧库改名保留并禁止连接，目标库使用原服务库名。共享路径继续指向已核验的文件，版本与任务 ID 均不变。待发布程序更新挂载后再启动新 API 和控制器。核对三项部署的 SHA、健康检查、登录入口和字体响应。若需回退，先停写并备份新增数据，恢复与旧版配套的库及文件，再恢复旧应用。下方记录按各阶段完成时的状态保留。

## Web 字体独立发布（2026-12-29）

北京主节点已启用 `/opt/traincloud/fonts`，并已安装支持[增量同步](../deploy/ci/README.md#独立字体发布)的 [receive.py](../deploy/ci/receive.py)。线上 `/opt/traincloud/static-1220/deploy/overlays/cpu-demo/site.inc` 和 `traincloud-nginx-f7mm2d8k55` 的同名配置已同步，Nginx 通过语法检查后平滑重载。线上仍由 IP 和域名两个 server 共用该文件，仓库模板将同一规则写在 [default.conf](../deploy/overlays/cpu-demo/default.conf) 内。不要用模板覆盖线上证书配置。

字体独立部署时 Web、API、控制器保持 `573da038ee170abfb59da16e0a513ff1356279c9`。当时 Web 使用原 `/assets/` 地址，版本目录内的 `fonts/` 通过硬链接提供新的内容地址。共享目录保留 142 个原文件名和 165 个 SHA-256 文件名，重复内容共享磁盘数据。工作区的 125 片中复用 102 片，首次补传 23 片共 1,790,244 字节。以后由接收程序给 Web 加只读的 `web-fonts` 挂载，覆盖容器内的 `/usr/share/nginx/html/fonts`。旧页面仍能按原文件名加载。

已逐项比对 307 个 HTTPS 地址的内容。在 443、7443 上抽查了新旧路径的类型、缓存头、缺失响应和首页，公网另验一个 SHA-256 地址。线上再次查询全部摘要返回零缺片。原始站点配置和接收脚本备份在主节点 `/opt/traincloud/font-stage-573da038/`。回退时保留共享目录，恢复接收脚本前须核对发布工作流的协议。

工作区的云端构建得到 1,042,961 字节的应用包，不含 WOFF2。部署步骤已用本地模拟的 GitHub 和 SSH 分别验证补传一个分片和零补传。新挂载在集群通过服务端 dry-run，实际切换及 GitHub Actions 增量流程待包含工作流变更的 main 发布时复核。此次未发布应用，仍须遵守下方开发库切换安排。

## 开发库与实验队列（2026-12-29）

仓库按空 PostgreSQL 库直接建表，启动时不会迁移或清空现有库。合入 main 会触发实际发布。全新环境首次启动后创建管理员，再初始化流处理和组件管控所需的角色、授权与触发器。北京部署已从备份导入原有账号，切换步骤见上文。

客户端必须指定用户端或管理端。实验先保存为草稿，显式启动后按依赖与并发限制执行。API、控制器与网页需一起切换。启用 HDFS 后个人与公共数据上传均使用分片协议。

启用流处理的部署需同步[状态触发器](../deploy/stream/enable.sql)以跳过草稿事件。基础设施 SQL 独立于应用发布。控制器仍按租户预留、Kueue 准入和 Kubernetes 节点资源运行。未调整线上资源池、接收程序或发布大小上限。

## 训练与评估扩展的发布边界（2026-12-27）

本次为仓库和本地验证记录，未变更线上服务。应用包包含三套模型和八套数据集，示例经 LZMA 压缩和 Base85 编码写入代码 ConfigMap，离线运行依赖沿用原镜像。接收程序、8 MiB 归档限制和 900,000 字节代码限制保持原样。构建后用接收程序的 `unpack` 校验归档。工作台字体继续按需加载，每片小于 100 KiB。

CPU 演示清单保持 `ALLOW_PYTHON_METRICS=false`，未配置时同样关闭。普通用户可使用内置指标与加权评分。管理员 Python 评测须另行在可信环境配置 API 和控制器，独立于奖励插件开关。应用发布不会改写线上 ConfigMap 中的部署开关。离线用例只读取包内示例，联网导入需要目标集群能访问 Hub。参见[训练与评测配置](training-evaluation.md)。

## 七阶段流水线发布与复核（2026-12-27）

本次调整工作台表单、训练结果和单序列因果分词器的输入。因果语言模型统一用相同的输入字段采样、评分和导出。发布前确认三节点就绪、无运行中的 Job。发布后核对三个 Deployment 的版本与就绪数。

按[七阶段示例](../README.md#用两个数据集串联七阶段)验收云端 CPU 集群时，检查预训练的 HDFS 分集、两个不同节点的进程与权重摘要，确认评估基线和最终模型为不同版本。用标准 Transformers 离线重载下载包，按评估模板和生成参数复测。此项与本机单卡共享两个 GPU 调度额度的验收分开记录。

实测版本 [5fd8aa2](https://github.com/LynxPeng/CloudComputing/actions/runs/52044799673) 的网页、API、控制器均为单副本就绪。普通用户从网页一次提交七阶段，全部在第一次执行完成。HDFS 数据准备后得到 1,963 / 108 / 108 条记录。预训练的两个 Gloo 进程各完成 320 步，两个节点的 SHA-256 与下载后逐参数计算的摘要一致。随后完成 240 步继续预训练、1,600 步指令微调与 60 步 GRPO。八个检查点可在模型分支图查看。七笔账单结算后占用归零。

本次使用 822,784 参数的 GPT-2，GRPO 有 49 步同时记录正的奖励标准差和非零梯度，导出权重与微调权重不同。对官方指令样例的 10 条测试记录，预训练模型命中 0 条，最终模型命中 8 条。分别下载两个模型后使用 Transformers 离线复测，与云端报告一致。样例只用于验证流程。未在本轮云端实验中执行恢复或 GPU 训练。

观察到 Pod 结束与 Job 终态之间存在间隔。后续修复在此期间保留执行中的状态并说明正在等待确认，收到终态后才登记最终产物和结算。回归测试覆盖成功及失败的 Pod、尚未确认的 Job 和重新调度的 Pod。查看集群概览时，CPU 总容量与用量表采用相同的小数精度。

## 个人原始数据（2026-12-26）

本集群已按[集群说明](../deploy/cluster/README.md#3-hdfs)建立 /traincloud/private，归 hadoop，权限 1733。已确认 dfs.permissions.enabled 为 true。使用临时身份创建 700 子目录，第二个身份访问其内部路径的 WebHDFS 请求收到 403。WebHDFS 采用简单认证，依赖集群内可信调用者与网络隔离，不能为用户开放直连。

个人上传会话存于 gallery_upload，scope 为 private。目录名使用账号 UUID，文件名含版本 UUID 和 SHA-256。数据准备任务由控制器传递 PRIVATE_DATASET_OWNER，按真实任务归属核对路径，不挂载原始文件。运维核对 HDFS 路径、目录属主、上传会话及 asset_version.storage_path 时须同时匹配所有者与版本。禁止跨租户按哈希合并。未完成上传与成功版本均计入 HDFS 占用，合并需预留额外副本空间。

## 公共语料分片上传（2026-12-26）

沿用现有 API 到 WebHDFS 的网络策略与 17 MiB 网关请求上限。每次只传 4 MiB，较慢的上传需按链路调整网关超时。API 进程内的后台任务经 WebHDFS 读分片、写合并文件并回读，PostgreSQL 的 gallery_upload 和 gallery_part 保存会话和确认记录。会话级咨询锁避免重复合并。重启后由管理员从待处理记录继续。

临时分片与合并文件位于 /traincloud/gallery/.upload-{会话 UUID}/。成功后原子重命名到摘要路径或复用同内容文件，并清理临时目录。峰值空间应预算两份逻辑文件再乘副本数。单文件协议上限不代表集群容量。未完成的记录由本人放弃后清理，不按时间自动删除。出现 Pending gallery part cleanup 日志时按 UUID 检查状态和目录，避免删除在途分片或历史版本。数据准备任务还需为临时 SQLite、输出集以及打乱顺序时每条约 8 字节的行号预留工作节点资源。

## 管理员维护广场（2026-12-26）

云端已更新 traincloud-hdfs/hdfs-internal，允许 traincloud 命名空间内 app=traincloud-api 的 Pod 访问 TCP 9870、9864。API 已验证可读 /traincloud/gallery。升级旧集群时应用 [HA 网络策略](../deploy/cluster/ha/network.yaml)，原有工作任务标签继续使用。

内置源使用 gallery/ 共享卷路径。管理员上传的内容只写 HDFS，个人版本的 hdfs-gallery/ 标识由执行器解析，数据准备 Job 不挂载该源文件。HDFS 中的文件按内容摘要共享。替换文件、下架和并发编辑冲突后不自动删除数据，清理前需同时检查 gallery_entry、asset_version 的引用及在途任务。HDFS 未恢复时禁止将上传降级到共享卷。

## 广场原始数据与 HDFS（2026-12-26）

已按[集群说明](../deploy/cluster/README.md#3-hdfs)创建 /traincloud/gallery，属主 traincloud，权限 700。云端已实际写入三份公共 JSONL，共 1,255,244 字节。HDFS fsck 报告三个块均有两份在线副本，无缺失或损坏。相同内容的中文语料供两个独立任务使用，四份处理结果均登记为用户数据集。验收账号的租户已停用。

复用现有 WebHDFS HA、双副本和网络策略，无需新增常驻服务。API 与控制器应共同设置 WEBHDFS_ENABLED=true。命中 gallery/ 的原始输入时控制器向数据准备 Job 添加访问标签与 GALLERY_HDFS 环境变量。可用 `kubectl -n traincloud-hdfs exec jn-0 -- hdfs dfs -ls /traincloud/gallery` 核对公共源文件的摘要及副本数。任务结果 source_storage 表示真实读取位置，源文件摘要应与所选版本一致。排错时先检查 NameNode 角色、Job 标签和数据节点网络。未通过校验时任务失败。

## 组件管控（2026-12-26）

管理入口为 `/admin#components`。云端 traincloud-stream/live 在 worker-02 运行 relay、flink、ops 三个容器，后者使用离线控制面镜像、tc-ops ConfigMap、ops-db Secret 和单独挂载的服务账号令牌。重建 live 时按[组件管控部署](../deploy/ops/README.md)渲染包含三个容器的清单。受限发布程序不会更新此处的 RBAC、脚本或 jar。投递器已读取 stream_gate，旧 jar 回退副本位于 worker-02 的 /opt/traincloud/stream/before-ops.jar.bak。

应用 51de8c1 上线后通过 HTTPS 核对六个组件共 17 个 Pod 就绪。管理员在网页实际保存 Redis RDB 快照并创建 Flink 检查点 #22。通过管理 API 巡检 HDFS、Kafka、Kueue、PostgreSQL，六条操作均成功且有记录，未登录请求返回 401。live 重建期间短时出现连接未就绪，后续采样恢复。

切主仅核验确认框和隔离模拟，Kueue 的 Hold 与 None 补丁经过服务端 dry-run，未在生产切主或暂停准入、投递。执行器的权限自检允许指定实例的 exec，拒绝对 PostgreSQL Pod 的 exec。

## Redis 共享缓存（2026-12-26）

traincloud-redis 命名空间运行三组 Redis 7.4.12 与 Sentinel，数据卷 data-cache-0 至 data-cache-2。受限 API 凭据存于 traincloud 的 traincloud-cache，内部凭据存于 traincloud-redis 的 cache-credentials。仓库中的 [API 缓存配置](../deploy/overlays/cpu-cluster/cache.yaml) 由扩展集群清单引入，用 redis-py-741 ConfigMap 挂载已验证的 redis-py 7.4.1 wheel。部署、检查与回退见 [Redis 运维说明](../deploy/redis/README.md)。Redis 仅缓存可重建数据，不能替代 PostgreSQL 备份。

接入应用前暂停新建主实例的命令处理 16 秒，Sentinel 在约 8 秒后将 cache-1 提升为主，cache-0 恢复并成为副本。三个实例均读到已复制的测试值。RDB 后台保存与 AOF 写入状态正常。故障时以 Sentinel 实时拓扑为准，不能固定连接 cache-0。

## 训练流处理（2026-12-26）

应用 8a753c2 与独立组件完成[真实双机验证](implementation-progress.md)。维护时检查 relay 的双整数锁、Java 8 时间解析、SSE 回放和模拟账单。Flink 进程内检查点恢复与 Pod 重建后的 Kafka 重放分开验收，本轮重建验证了后者。

worker-02 上的 traincloud-stream 独立部署 Kafka 3.9.1、relay 与 Flink 1.20.3。运行文件在 /opt/traincloud/stream，数据库专用凭据在该命名空间的 stream-db Secret。traincloud-execution 的 STREAM_ENABLED 已设为 true。主节点升级前备份在 /var/backups/traincloud/pre-stream-20261226T072806Z。Flink 通过 hadoop-client 访问 HA 逻辑命名空间，检查点位于 /traincloud-flink/checkpoints。单副本暂不提供节点级容灾。新增组件、数据库触发器及 NetworkPolicy 需要[单独部署](../deploy/stream/README.md)，main 发布只更新应用。云端已核对分区、HDFS 检查点和合成窗口告警，部署后按普通用户入口复测 SSE 与账单。

应用发布、租户与训练验收核对日期为 2026-12-26，域名与证书为 2026-12-21，其余信息为 2026-12-20（UTC+8）。本文记录 TrainCloud 云端服务器的部署情况。更换服务器、证书方案或发布流程后，直接修订对应章节。IP、版本和资源量以操作前的查询结果为准。

| 要做的事 | 先看这里 |
|---|---|
| 访问演示、确认账号或处理浏览器警告 | [访问与证书](#访问与证书) |
| 登录服务器、核对安全组或更换节点 | [服务器与网络](#服务器与网络) |
| 排查任务等待、内存不足或文件不可见 | [任务调度与存储](#任务调度与存储) |
| 修改代码、更新镜像或恢复发布 | [部署与发布](#部署与发布) |
| 确认线上是否正常 | [只读检查](#只读检查) · [验收范围](#验收范围) |

## 访问与证书

### 站点和账号

| 入口 | 行为 |
|---|---|
| [主入口](https://101.200.144.116/) | 主节点 TCP 443 → Web Pod 8443 |
| [备用入口](https://101.200.144.116:7443/) | 主节点 TCP 7443 → Web Pod 7443，与主入口共用站点和证书 |
| [王菁芃大作业.site](https://xn--vhq83a48sdq1apwprwb.site/) | 同一站点，443 和 7443 按 SNI 使用域名证书。公网访问受限，见[域名](#域名) |
| [HTTP 跳转](http://101.200.144.116:7080/) | 7080 返回 308，保留路径和查询参数，转到同一主机的 HTTPS 7443 |
| TCP 80 | 平时没有网页监听。Certbot 的 HTTP-01 验证临时占用此端口，需保持公网可达 |

- 普通用户从 `/` 登录或注册，管理员从 `/admin` 登录并访问 `/admin/users`。四个旧账号已在备份后直接写入互不重复的测试邮箱作为登录名，未验证收件能力。保留账号 ID、角色、密码及资产归属。建议通过「个人资料」换绑实际邮箱。初始凭据位于部署者 Windows 账户的 `%USERPROFILE%\.traincloud` 目录下，可按 `*-static-1220\login.txt` 定位。改密后以现有账号为准。不要把密码、会话、私钥、入群令牌或 Secret 内容写入仓库、命令输出或聊天记录。
- 自助注册时设置密码并完成 ALTCHA 验证，30 分钟内点击邮件链接即可激活。主节点已更新控制面镜像、`RUNTIME`、Nginx 注册限流及 API 的 `traincloud-registration` Secret 引用。发信配置与密钥在部署者本地 `%USERPROFILE%\.traincloud\registration\` 加密保存，主入口为邮件链接源地址。重新部署时检查注册、收信、激活、邮箱登录、角色隔离及测试账号清理。应用发布不会同步这些基础设施配置。
- Nginx 将 `/api/` 转发到 `traincloud-api:8000`，前端使用同源接口。`AUTH_COOKIE_SECURE=true`，登录与 API 调用直接使用 HTTPS。普通用户访问 `/api/admin/cluster` 应收到 403，未登录访问 `/api/auth/me` 返回 401 属于预期行为。

### 域名

`王菁芃大作业.site` 的 ASCII 名为 `xn--vhq83a48sdq1apwprwb.site`。阿里云根记录 `@ A 101.200.144.116`，TTL 600 秒。2026-12-21 本机和 `223.5.5.5` 均已解析到主节点。域名证书只覆盖根域名。

域名证书上线后，Windows curl 公网直连 443、7443 一度通过证书校验并返回首页 200，后续复测两个端口均在握手时被重置。同机 Node.js 在两个端口均验证了域名证书并取得 TrainCloud 首页 200。域名 HTTP 7080 返回阿里云 `403 Non-compliance ICP Filing`。IP 入口仍正常。请在[阿里云备案控制台](https://bsn.console.aliyun.com/)核实备案及接入状态，解除限制后复测公网访问和 HTTP-01 续期。非标准端口同样适用[阿里云备案要求](https://help.aliyun.com/zh/icp-filing/basic-icp-service/user-guide/icp-filing-server-access-information-check)。

### 域名证书与自动续期

主节点使用现有 Certbot 独立签发 Let's Encrypt 证书 `traincloud-domain`。首张证书到期时间为北京时间 2027-03-20 23:51:37。续期配置在 `/etc/letsencrypt/renewal/traincloud-domain.conf`，证书链与私钥位于 `/etc/letsencrypt/live/traincloud-domain/`。

- `traincloud-domain-tls.timer` 已启用，每天 05:10 和 17:10 起随机延后最多 45 分钟检查，错开 IP 证书任务。手动触发同名服务成功，当前证书尚未到续期时间。主节点验证 443、7443 均返回首页 200，证书指纹与磁盘一致。
- **域名模拟续期尚未通过。** 两次 [HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge) 验证均在 80 端口收到 403，重试日志见主节点 `/opt/traincloud/domain-tls/renew-test.log`。解除限制后执行 `/opt/traincloud/ip-tls/env/bin/certbot renew --cert-name traincloud-domain --dry-run --no-random-sleep-on-renew`，确认通过后再核对真实续期及线上证书。
- `/opt/traincloud/domain-tls/apply` 校验域名及证书链，只合并更新 `traincloud/traincloud-tls` 的 `domain.crt`、`domain.key`。IP 脚本继续维护 `tls.crt`、`tls.key`。避免用单张证书整体替换 Secret。脚本等待挂载同步，按需检查并热加载 Nginx，校验两个端口的域名证书指纹和首页。
- 主节点 `/opt/traincloud/static-1220/deploy/overlays/cpu-demo/` 的 `default.conf` 包含 IP 默认站点和域名站点，二者引用 `site.inc` 共用页面、限流和代理配置。`kustomization.yaml` 一并生成这两个文件。线上直接更新现用 ConfigMap，重新渲染时名称哈希会变化。仓库通用 CPU 模板仍仅使用默认证书。变更前的 Nginx 配置和清单备份在 `/opt/traincloud/domain-tls/`。

### IP 证书与自动续期

当前使用 [Let’s Encrypt 短期 IP 证书](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)。签发和续期在主节点完成。证书约六天有效，续期后指纹会改变，使用系统信任库验证。本机旧的自签名证书已停用。

| 主节点位置 | 用途 |
|---|---|
| `/opt/traincloud/ip-tls/env/bin/certbot` | 独立安装的 Certbot 5.12.1，证书名 `traincloud-ip`，配置 `shortlived`、`standalone` |
| `/etc/letsencrypt/renewal/traincloud-ip.conf`、`/etc/letsencrypt/live/traincloud-ip/` | 续期配置、证书链和私钥。仅在主机上处理私钥 |
| `/etc/systemd/system/traincloud-ip-tls.timer` 和同名 `.service` | 定时器已启用。主机时间每天 02:10 和 14:10 起随机延后最多 45 分钟检查一次 |
| `/opt/traincloud/ip-tls/apply` | 续期检查成功后校验 IP 和证书链，按需更新 `traincloud/traincloud-tls`，等待 Pod 内 `/etc/traincloud/tls` 同步，校验 Nginx 配置、热加载并验证两个端口 |

- 若证书即将过期，先检查定时器、服务日志、80 端口占用和公网可达性。若磁盘证书已更新而线上仍旧，依次比较磁盘、Secret 的公开证书、Pod 挂载和公网证书。更换 IP 时同步更新域名 A 记录、IP 证书申请和 IP `apply` 内的目标地址。
- 原 Chrome 会话曾在拿到新证书后仍显示红色警告，原因尚未确认。独立 Chrome 会话、Windows 和 Node.js 均验证通过。再遇到时对照浏览器证书、全新会话、直连和代理路径，在警告解除前不要输入凭据。保留证书校验。

## 服务器与网络

三台云端服务器均为阿里云 ECS 经济型 e，按量付费 `PostPaid`、非抢占 `NoSpot`。固定使用这三台机器，任务结束不会释放 ECS，空闲仍会计费。平台只调度 Kubernetes Job。没有按任务购买或回收服务器的服务。

| K3s 节点 | 规格 | ECS 实例 ID | 私网 IP | 公网 IP |
|---|---|---|---|---|
| `traincloud-master` | 2 核 4 GiB · `ecs.e-c1m2.large` | `i-2ze5odpg1mqt9sqpwo0v` | `172.29.4.27` | `101.200.144.116` |
| `worker-01` | 2 核 8 GiB · `ecs.e-c1m4.large` | `i-2ze2gpoussht5cyo9avj` | `172.29.4.29` | `101.201.69.166` |
| `worker-02` | 4 核 8 GiB · `ecs.e-c1m2.xlarge` | `i-2ze63eb81bve3qiqk3c9` | `172.29.4.28` | `112.125.88.62` |

- VPC `vpc-2zes81vm42ei03j5vqm3a`，交换机 `vsw-2zegq9w4p4mhu0eq449hh`。集群节点、数据库和共享文件通信走内网。计算节点通过 `https://172.29.4.27:6443` 入群。
- 共享安全组 `sg-2zehbju6z3uz5t6j7e52` 覆盖三台 ECS。当前公网 IPv4 入站允许 TCP 22、80、443、3389 和 ICMP。主节点另绑定 `sg-2zed9irfrwuumizhewgk`，仅为 7080、7443 放行 `0.0.0.0/0`。规则允许和服务实际监听要分别查。变更共享组会影响两台计算节点及 SSH 发布通道。
- Ubuntu 24.04.5 LTS amd64，K3s `v1.37.3+k3s1`，containerd `2.3.7-k3s1`。主节点启用 `k3s`、`nfs-server`，计算节点启用 `k3s-agent`。配置在 `/etc/rancher/k3s/config.yaml`，其中可能含凭据。主节点启用 Secret 加密并禁用 Traefik 和 ServiceLB，网页直接使用 `hostPort`。
- 远程检查见[阿里云 Workbench CLI 使用说明](#阿里云-workbench-cli)。`worker-01` 核对时存在 `/var/run/reboot-required`，未重启，维护前重新检查节点上是否有运行任务。

## 任务调度与存储

### 调度规则

首次[应用发布](https://github.com/LynxPeng/CloudComputing/actions/runs/51894612765)后从普通用户入口实测。双机 Job 等待 Kueue 28 秒，排队期间积分为零。准入后两个容器各执行 23 秒和 22 秒，合计 45 核秒，模拟扣费 1.518750。首次恢复遇到 Transformers 向 PyTorch 传入 `cpu:0` 导致优化器状态加载失败。修复版在云端以同一检查点重新验证，从第 4 步开始，最终两节点参数摘要均与连续训练一致。仅双机 CPU 路径使用 `CpuDDPArguments` 处理设备映射。复测见 [verify_distributed.py](../tests/verify_distributed.py)。

2026-12-26 在主节点安装 Kueue v0.21.2（离线镜像，IfNotPresent）。仓库的 [cpu-cluster](../deploy/overlays/cpu-cluster/README.md) 清单包含 Kueue、分布式训练、HDFS、事件流和 Redis 配置。线上仍沿用之前安装的配置，本次未重新应用。LocalQueue `training` 连接 ClusterQueue `traincloud-cpu`，总量为 4 核、10 GiB 内存、24 GiB 临时盘。Kueue 对挂起的 Job 准入后才开始 Job 期限计时。租户预留覆盖排队过程，扣费始于工作容器运行。

[HDFS 3.4.2 高可用集群](../deploy/cluster/ha/README.md) 位于 traincloud-hdfs。nn-0 在主节点，nn-1 在 worker-02，每个 Pod 均有 ZKFC。三台机器各一个 JournalNode 和 ZooKeeper 3.8.4 成员，两台工作节点各一个 DataNode。10 个 local-path 卷，数据副本数为 2。通过 `kubectl -n traincloud-hdfs exec jn-0 -- hdfs haadmin -getAllServiceState` 查看当前角色。使用 hadoop-ha 配置，旧 hadoop 配置保留供迁移核对。2026-12-26 在原数据卷上初始化共享日志，冷备及演练记录位于主节点 `/var/backups/traincloud/hdfs-ha-20261226/`。常规平台备份不包含 HDFS 缓存，升级前共享产物和数据库备份位于 `/var/backups/traincloud/pre-distributed-20261226T040503Z/`。

主节点承载网页、API、任务控制器、PostgreSQL 和共享存储。`traincloud` 命名空间的 `traincloud-execution` ConfigMap 选择 `TRAIN_DEVICE=cpu`。两台计算节点使用标签 `traincloud.io/worker=cpu` 和同名 `NoSchedule` 污点，控制器通过 `CPU_NODE_SELECTOR`、`CPU_TOLERATIONS` 生成工作 Pod。

单机任务各创建一个 Pod，双机任务使用一个 Indexed Job 和两个强制分散的 Pod。两台机器各为系统预留 350m CPU 和 650 MiB 内存，核对时可分配 CPU 分别为 1650m、3650m。每个 DataNode 请求 100m CPU 和 384 MiB 内存。判断任务能否放下时，按单个节点的可分配量扣除已调度请求，并查看 Pod 调度事件。

| 每个 Pod | CPU 请求 / 上限 | 内存请求及上限 |
|---|---|---|
| 数据准备、分词与模型准备 | 1 核 / 1 核 | 1024 MiB |
| 模型或数据集导入、各训练阶段、评估 | 1 核 / 1 核 | 1792 MiB |

- 上表为 CPU 部署默认值，临时磁盘分别为 2048 和 4096 MiB。允许[自定义容器配置](../README.md#容器配置)，共享存储容量单独检查。单任务超租户上限时拒绝提交，合计超限时排队，获准执行后才创建 Job。Job 默认期限 14400 秒，包含 Kubernetes 调度等待时间。
- [个人租户与计费](../README.md#租户与训练计费)已部署。用户打开 `/billing` 查看本人账单，管理员进入 `/admin/billing` 选择租户调整费率、配额和访问状态。准入时冻结费率，按容器运行时间结算模拟积分。工作容器通过 NFS 的 subPath 挂载独立执行目录和只读输入。
- 云端服务器的配置上限为 `MAX_MODEL_PARAMETERS=15000000`、`MAX_TRAIN_BATCH_SIZE=4`、`MAX_SEQUENCE_LENGTH=256`。这些上限不保证所有组合都能在内存限制内运行。`ALLOW_PYTHON_REWARDS=false`，未配置 GPU 和外部 MLflow 跟踪地址。
- [controller.py](../traincloud/controller.py) 负责读取环境并协调 Job。修改 CPU 资源规则时同步检查 [静态调度测试](../tests/test_static_cpu.py)，保留 [WSL 本地 GPU 配置](../deploy/overlays/local/kustomization.yaml) 的独立行为。

### 持久化与恢复边界

| 数据 | 主节点实现 | 恢复时注意 |
|---|---|---|
| 账号、会话、任务状态、资产登记 | `traincloud-postgres` StatefulSet，`postgres:17.7-bookworm`，Secret `traincloud-database`，PVC `database-traincloud-postgres-0`，5 GiB | 本机 `local-path` 卷，回收策略 `Delete`。删除 PVC 可能同时删除数据库数据 |
| 数据文件、检查点、模型和日志 | PVC `traincloud-artifacts` → 本地 PV `traincloud-static-artifacts`，10 GiB，`/srv/traincloud/artifacts`，回收策略 `Retain` | API 与控制器挂载 PVC，计算 Pod 通过内网 NFS 访问同一目录，容器内统一映射为 `/artifacts` |

NFS 导出配置位于 `/etc/exports.d/traincloud.exports`，仅允许 `172.29.4.29` 和 `172.29.4.28`，使用 `all_squash` 和 UID/GID 10001。计算节点安装了 `nfs-common`。新增或替换节点要同步核对导出名单、主机地址、挂载权限、标签、污点和本地镜像。

数据库和产物都依赖单台主节点的磁盘。当前环境使用新建数据库，未迁入旧环境记录。迁机或释放主节点前先检查在途任务，一致地备份 PostgreSQL 和产物目录，核实可恢复性。GitHub 发布包不包含这些数据。

## 部署与发布

### 代码和线上版本

- Windows 工作区为 `D:\Projects\CloudComputing`，公开仓库 [LynxPeng/CloudComputing](https://github.com/LynxPeng/CloudComputing)。确认线上版本时，核对 API、控制器和网页三个 Deployment 的 `traincloud.io/revision`，应与 [最近一次成功部署到云端服务器的提交](https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml?query=branch%3Amain) 一致。
- [Apifox](apifox.md) 由 Git Webhook 同步，可能先于应用发布完成。遇到文档与线上响应不一致时，分别检查 Apifox 的同步提交和实际部署版本。文档、示例和 CI 日志均按公开内容处理，凭据只记录存放位置。
- [GitHub Actions](../.github/workflows/traincloud.yml) 对 `main`、`codex/**` 推送和 PR 执行测试。推送或手动运行 `main` 会在检查通过后更新云端服务器上的应用。发布作业使用部署环境中的主机地址、SSH 主机公钥和部署密钥连接受限账户 `tc-release`。更换主节点要先核验 SSH 主机身份。
- 主机接收程序 `/usr/local/sbin/traincloud-receive` 对应 [receive.py](../deploy/ci/receive.py)。运行时清单为 `/opt/traincloud/releases/RUNTIME`。后台代码挂载自不可变 ConfigMap `tc-code-<完整 SHA>`，控制器通过 `TRAINCLOUD_CODE_MAP` 传给新 Job。网页挂载 `/opt/traincloud/releases/<完整 SHA>`。发布失败会尝试恢复 Pod 模板，数据库和产物不随之回滚。详见[发布说明](../deploy/ci/README.md)。

### 集群配置与离线镜像

[官方示例](../README.md#官方测试示例)已在云端验证 nano-gpt 和 Tiny Shakespeare。镜像构建复制 `traincloud/fixtures`，应用发布时 [pack_examples.py](../deploy/ci/pack_examples.py) 将示例编码到同一版本 ConfigMap 的 `_example_data.py`。2026-12-26 首次打包超过 8 MiB，改用 [package_release.py](../deploy/ci/package_release.py) 对文本进行 ZIP LZMA 压缩，保留原有字体和示例。CI 用接收程序的 `unpack` 检查 8 MiB 压缩包与 900,000 字节代码上限。新增示例前应检查剩余空间。

首次选用将完整文件原子发布到 `/artifacts/examples/<示例 ID>/<内容摘要>/`，数据库按账号登记。历史版本可能仍被任务引用，迁移或备份须保留。上线后可登录查看目录，重复选用同一示例核对版本 ID，再检查模型下载和数据分集。仅查看示例不会创建训练任务。

**不要用仓库的通用清单直接覆盖云端服务器的现有配置。** 线上基础目录为 `/opt/traincloud/static-1220`。其中的 `deploy/overlays/cpu-demo/kustomization.yaml` 额外设置了 `ARTIFACT_NFS_SERVER=172.29.4.27` 与 `ARTIFACT_NFS_PATH=/srv/traincloud/artifacts`。漏掉任一项都会影响跨节点作业。重应用基础清单时还要核对版本挂载，必要时按发布说明重跑当前 `main`。

| 变更范围 | 维护方式 |
|---|---|
| 应用 Python、SQL、前端构建产物 | 通过发布工作流更新。单副本网页切换期间可能短暂中断 |
| 监听端口、Nginx 配置、K3s 清单、NFS、安全组、证书、接收程序 | 单独维护，GitHub 应用发布不下发这些配置。7080 / 7443 已在线生效，对应配置见 [default.conf](../deploy/overlays/cpu-demo/default.conf) 和 [kustomization.yaml](../deploy/overlays/cpu-demo/kustomization.yaml) |
| Python 依赖与基础镜像 | 按 [CPU 部署说明](../deploy/overlays/cpu-demo/README.md) 构建、验证并导入相应节点，核实后更新 `RUNTIME`。仅更改 requirements 会被接收程序拒绝 |

主节点覆盖仓库 CPU 模板的控制面标签，使用含 `altcha==2.6.0` 的 `traincloud/control-plane:static-cpu-altcha-v1` 与 `traincloud/web:static-cpu-v1`，计算节点的 `WORKER_IMAGE` 和 `TRAINING_IMAGE` 均为 `traincloud/training-worker:static-cpu-v1`。K3s 离线归档目录为 `/var/lib/rancher/k3s/agent/images/`。主节点有 `core.tar`、`base.tar`、`control-registration.tar`，计算节点有 `core.tar`、`worker.tar`。重建节点前核对归档和 `k3s ctr images ls -q` 的实际标签。

## 只读检查

### 阿里云 Workbench CLI

三台云端服务器均位于华北 2，地域 ID 为 `cn-beijing`，可用区为 `cn-beijing-f`。本机使用 Workbench CLI 的 `default` 配置。使用 `alibabacloud-workbench-cli` 技能时，先核对地域、实例 ID 和目标路径。

在 Windows PowerShell 中执行以下命令。先列出实例核对归属，再指定云端服务器的主节点执行检查，避免误用本机 WSL 的 Kubernetes 上下文。

```powershell
$region = 'cn-beijing'
workbench list ecs --region $region
$master = 'i-2ze5odpg1mqt9sqpwo0v'
$check = @'
kubectl get nodes -L traincloud.io/worker
kubectl top nodes
kubectl -n traincloud get deploy,sts,pods,jobs,pvc -o wide
kubectl -n traincloud get deploy -o custom-columns='NAME:.metadata.name,REV:.spec.template.metadata.annotations.traincloud\.io/revision,READY:.status.readyReplicas'
kubectl -n traincloud get events --field-selector type=Warning --sort-by=.lastTimestamp | tail -10
systemctl list-timers traincloud-ip-tls.timer traincloud-domain-tls.timer --no-pager
journalctl -u traincloud-ip-tls.service -u traincloud-domain-tls.service -n 16 --no-pager
'@
workbench exec -i $master -r $region --timeout 60 -c $check
```

### 本机访问检查

从本机检查地址、跳转和公共证书信任。`verify=0` 且最终返回 200 表示 curl 完成了证书校验并取得首页。

```powershell
$domain = 'xn--vhq83a48sdq1apwprwb.site'
foreach ($name in $domain, '101.200.144.116') {
    foreach ($url in "https://$name/", "https://${name}:7443/", "http://${name}:7080/") {
        curl.exe --noproxy '*' -fsSL --max-time 12 -o NUL -w 'HTTP %{http_code} verify=%{ssl_verify_result} %{url_effective}\n' $url
    }
}
Resolve-DnsName xn--vhq83a48sdq1apwprwb.site -Type A -Server dns3.hichina.com
Resolve-DnsName xn--vhq83a48sdq1apwprwb.site -Type A -Server 223.5.5.5
```

## 验收范围

- 三节点 Ready，网页、API、控制器和数据库各一份就绪。已验证两类账号、权限隔离、跨节点文件读写、IP 的两个 HTTPS 入口、IP 的 7080 跳转和 IP 证书模拟续期。域名验证结果见[域名证书与自动续期](#域名证书与自动续期)。真实的下一次自动续期仍需通过定时器日志核对。
- 两台工作节点都已加载 PyTorch `2.10.0+cpu`、Transformers `4.57.6`、TRL `0.24.0`、Datasets `4.4.1` 和 PyArrow `26.0.1`，检查覆盖 Trainer 与 GRPOTrainer 导入和 CPU 张量运算。
- `demo` 的 `K3s deployment check` 数据准备任务 `a0a860a0-8946-467e-a2fe-545049c8ade0` 由调度器放到 `worker-02`，20 条样本划分为训练 12、验证 4、测试 4，已登记产物。历史任务查平台数据库，Kubernetes 中完成的 Job 可能已清理。
- 2026-12-26 [发布工作流](https://github.com/LynxPeng/CloudComputing/actions/runs/51889469048)成功。API、控制器和网页均为 `bae73b6`。发布前的数据库和产物备份位于主节点 `/var/backups/traincloud/pre-tenant-20261226T031621Z/`。Apifox 的 Git SHA 与两个租户接口已同步，但日志显示 7 份 Markdown 导入失败，前后端交接正文仍为旧版。排查 Git 同步时核对 Markdown 导入日志及正文。
- 两个临时租户各限制一个并发任务。匿名访问和错误密码返回 401，错误入口与越权管理返回 403，跨租户任务查询、取消、资产引用及下载返回 404。停用撤销会话并阻止登录，重新启用后旧会话依然无效。超出单任务配额返回 422。
- 两个租户分别在 worker-02、worker-01 完成 40 步和 12 步 CPU 继续预训练，容器运行时间重叠 25 秒。每次申请 1 核、1792 MiB 内存、4096 MiB 临时磁盘。租户 A 首次准入后 CPU 单价由 100 调至 200，原任务仍按旧价结算 0.911250 积分。第二个任务排队，获准后取消，按新价结算 0.265159，重新运行 6 步结算 1.045972。租户 B 结算 0.945000。四笔均已独立复算，配额全部释放。
- 已归档测试用量、设置变更和任务目录至主节点 `/var/backups/traincloud/acceptance-bae73b6-0b8dd31459/`，清理临时账号、任务、专属资产记录和测试 Job。原有 5 个账号、1 个已完成任务保留。此次未进行 GPU 或七阶段云端验收。其他环境的证据见[实施进度](implementation-progress.md)。
