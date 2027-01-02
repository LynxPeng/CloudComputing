# 从本地提交到云端服务器发布

## 日常使用

改动接口时，先按 [Apifox 指南](../../docs/apifox.md) 核对 `reference/TrainCloud.openapi.json` 和相关 Markdown，再提交。Apifox 通过 Git Webhook 跟踪 `main`，与下方应用发布流程独立。工作流没有生成或上传 OpenAPI 的步骤，发布包也不包含规范和文档。即使只改文档，推送到 `main` 仍会触发测试与部署。

在项目根目录运行 PowerShell。先查看改动，新文件按名称加入版本库。脚本检测到未跟踪文件会中止，防止漏发模块或意外上传凭据。

```powershell
git status --short
./deploy/ci/publish.ps1 -Message "调整任务表单" -WhatIf
./deploy/ci/publish.ps1 -Message "调整任务表单"
```

脚本提交所有已跟踪改动和已暂存文件，推送当前分支。也可正常使用 git commit 和 git push。[工作流](../../.github/workflows/traincloud.yml) 在 main、codex/** 推送和拉取请求上跑测试。只有 main 推送或从 main 手动运行会发布。功能分支可先建 PR，合并后自动部署。保存文件不会触发提交。

- 后端使用 Linux、Python 3.11、CPU PyTorch 和临时 PostgreSQL，运行单元测试、数据库集成测试、Kustomize 渲染和七阶段微型训练验收。
- `images` 作业单独构建控制面、数据、CPU 训练和网页镜像。断网检查入口，使用 UID 10001 处理 JSONL、Parquet 和模型初始化，再用另一个容器训练一步，要求实际命中准备好的样本缓存。
- 前端使用 Node 24 与锁文件，测试、类型检查、构建，并打包同一提交的 Python 模块、SQL 和网页。GitHub 保存构建包 5 天。
- `apifox` 作业使用独立 PostgreSQL 运行[仓库内的后端接口回归](../../docs/apifox.md#自动回归)，无需构建网页或提供凭据。
- `apifox-team` 仅在推送或手动运行 main 时执行。它从 GitHub 的 `apifox-ci` 环境读取 `APIFOX_ACCESS_TOKEN`，在另一套隔离的 API 和数据库上运行 8 个团队场景。该环境只允许 main 分支使用。令牌缺失、过期或场景执行不完整都会阻止发布。
- 五项检查通过后才发布到云端服务器。部署作业串行，发布前再次比对 main 的最新提交。测试不连接训练集群，发布不创建训练任务。
- [运行记录](https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml) 的 deploy 步骤显示上线的 SHA。也可在主机运行以下命令。

```sh
kubectl -n traincloud get deploy -o custom-columns='SERVICE:.metadata.name,REVISION:.spec.template.metadata.annotations.traincloud\.io/revision,READY:.status.readyReplicas'
kubectl -n traincloud get pods
```

## 部署范围

前端作业运行 `npm --prefix web run build -- --mode cloud` 和 `python3 -m deploy.ci.package_release`，产出应用包 `release.zip` 和字体清单 `fonts.txt`。ZIP 不含字体，REVISION 和 RUNTIME 直接存储，其余文件采用 LZMA。打包时用接收端的解包函数验证 8 MiB 传输上限、16 MiB 展开上限、路径与代码体积。发布作业用 `unzip -p` 读取 REVISION。主节点 Python 需具备标准库 lzma 支持。

云端服务器使用[固定 CPU 节点](../overlays/cpu-demo/README.md)。接收程序将应用 Python 包和 SQL 放入按 Git SHA 命名的不可变 ConfigMap，网页放入主节点 /opt/traincloud/releases 下的对应版本目录。它依次更新 API、控制器和网页的 Pod 模板。新任务挂载控制器对应版本，已启动任务保留原版本。单副本网页切换时可能短暂不可用。

### 分卷发布与首次升级

打包器和接收端共用 [code_parts](receive.py)。按文件名排序并按 UTF-8 字节数装入 `tc-src-<SHA>-0`、`tc-src-<SHA>-1` 等不可变卷，单卷预算为 900,000 字节。完整模块不跨卷。离线示例 `_example_data.py` 独占 `tc-examples-<SHA>`，仅 API 挂载。若单个模块或示例包超限，须拆分该文件。构建日志列出每卷用量和余量。ZIP 仍限制 8 MiB、展开 16 MiB、最多 512 项，保留原有路径、字体和 RUNTIME 校验。

1. 首次发布前，管理员备份主节点 `/usr/local/sbin/traincloud-receive` 和三个 Deployment 的 Pod 模板。用本次 [receive.py](receive.py) 更新受限接收程序，保留 root 所有权、固定命令与原有权限。普通应用发布不会更新这个文件。旧接收程序仍会检查全部代码和示例合计是否超过 900,000 字节。
2. 暂停新任务提交和队列启动，等待已启动队列和独立任务结束，确认没有旧执行器的 Job 在等待或运行。旧版没有 `output-files.json`，新控制器会拒绝缺清单的结果。首次切换须同时更新控制器和工作代码。无须清库，启动时创建缺少的 `reconcile_retry` 表。
3. 用同一修订执行发布。核对 API 投影包含全部卷，控制器的 `TRAINCLOUD_CODE_MAP` 是逗号分隔的源码卷名，新 CPU Job 只挂载这些源码卷。单卷旧值仍可读取。检查示例列表、真实七阶段结果、恢复和重载后再开放提交。
4. 若切换失败，接收端按相反顺序恢复三个服务已改变的模板。保留旧版网页、字体和所有仍被引用的 ConfigMap。人工回退也应先排空任务并成套恢复模板，核对恢复后的版本和健康状态。新接收端仍能读取旧格式应用包。不要将数据卷或数据库随应用回滚。

发布完成后检查 API 和数据库连通性、HTTPS 首页及 JS 文件内容。更新或检查报错会尝试恢复上个 Pod 模板。历史代码与静态文件留存供回滚使用，清理前须排除所有 Deployment、Job 及回滚版本仍引用的资源。数据库内容不会随应用回退。开发阶段结构变化需另备空数据库，确认切换方案后再合入 main。回退应用时配套恢复原库和产物。手动回退可将修复或 git revert 提交推送至 main，重新走完整流程。旧运行无法覆盖已更新的 main。

## 独立字体发布

浏览器按 CSS 的 `unicode-range` 请求同源 `/fonts/<SHA-256>.woff2`。文件内容改变才会生成新地址。Nginx 缓存一年并标记 `immutable`，找不到文件时返回 404。普通 `npm --prefix web run build` 仍会输出完整的 `web/dist/fonts/`，供本机和独立容器离线使用。

1. 云端构建会校验 CSS 中的摘要与 `web/src/fonts/` 文件。清单每行记录一个摘要与源文件名。更新分片时一并提交对应 CSS 和字体文件。
2. 部署作业通过受限 SSH 发送 `FONT-LIST` 和摘要。服务器校验已有文件并仅返回缺失的摘要。全部命中时，作业直接发送应用包，不生成字体 ZIP。
3. 有缺片时，作业只从本次提交读取缺失的源文件，校验后用 `FONT-PUSH` 发送独立的无压缩 ZIP。接收端核对路径、文件头、长度与 SHA-256，单片小于 100 KiB，每批最多 512 片、16 MiB。同名文件不会被覆盖，摘要异常会中止发布。
4. 切换应用前再次检查 CSS 引用的全部分片。Web 只读挂载主节点 `/opt/traincloud/fonts` 到 `/usr/share/nginx/html/fonts`，发布后抽查一个字体响应。旧分片留给已经打开的页面和回滚版本，不随应用清理。

新主节点须先创建 root 所有的 `/opt/traincloud/fonts`（0755），安装接收脚本，并启用 [Nginx 字体规则](../overlays/cpu-demo/default.conf)。恢复时应从备份还原整个字体目录，当前提交的清单只能补齐当前页面用到的分片。可在主节点执行以下只读检查，完整命中时没有输出。

```sh
{ printf 'FONT-LIST\n'; cut -d' ' -f1 fonts.txt; } | /usr/bin/python3 -I /usr/local/sbin/traincloud-receive
```

## 主节点维护

- GitHub 的云端服务器部署环境仅允许 `main` 分支使用。[发布工作流](../../.github/workflows/traincloud.yml) 的 `deploy` 作业将部署密钥映射为 `DEPLOY_KEY`，仅供 `tc-release` 账号使用。`HOST` 和 `KNOWN_HOSTS` 分别对应公网地址和经 Workbench 核实的 SSH 主机公钥。更换主节点时重核主机身份并更新两项变量。
- 主机由 root 持有 /usr/local/sbin/traincloud-receive（本目录 receive.py 的安装副本）、/opt/traincloud/releases、/opt/traincloud/fonts 及发布账号的 authorized_keys。专用公钥限于 restrict 和固定命令，sudo 仅允许 /usr/bin/python3 -I /usr/local/sbin/traincloud-receive。SSH 仅从标准输入接收应用 ZIP、字体摘要查询和字体增量包。不要给该账号通用 sudo 或交互密钥。
- 依赖文件发生变化会阻止应用发布。管理员验证控制面和工作镜像后，用已验证源码的 sha256sum requirements*.txt 刷新 /opt/traincloud/releases/RUNTIME，再重跑最新 main 工作流。
- K3s 清单、云网络、权限、基础镜像和接收程序本身由管理员单独更新。首次迁移到固定节点时同步安装本目录的 receive.py 并刷新 RUNTIME。重新应用 cpu-demo 或 cpu-cluster 清单后应重跑 main 工作流以恢复版本挂载。应用发布保留现有 Secret、数据库卷和产物卷。
