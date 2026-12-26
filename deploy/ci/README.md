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
- 前端使用 Node 24 与锁文件，测试、类型检查、构建，并打包同一提交的 Python 模块、SQL 和网页。GitHub 保存构建包 5 天。
- `apifox` 作业使用独立 PostgreSQL 运行[仓库内的后端接口回归](../../docs/apifox.md#自动回归)，无需构建网页或提供凭据。
- `apifox-team` 仅在推送或手动运行 main 时执行。它从 GitHub 的 `apifox-ci` 环境读取 `APIFOX_ACCESS_TOKEN`，在另一套隔离的 API 和数据库上运行 8 个团队场景。该环境只允许 main 分支使用。令牌缺失、过期或场景执行不完整都会阻止发布。
- 四项检查通过后才发布到云端服务器。部署作业串行，发布前再次比对 main 的最新提交。测试不连接训练集群，发布不创建训练任务。
- [运行记录](https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml) 的 deploy 步骤显示上线的 SHA。也可在主机运行以下命令。

```sh
kubectl -n traincloud get deploy -o custom-columns='SERVICE:.metadata.name,REVISION:.spec.template.metadata.annotations.traincloud\.io/revision,READY:.status.readyReplicas'
kubectl -n traincloud get pods
```

## 部署范围

前端作业通过 `python3 -m deploy.ci.package_release` 构建 ZIP，文本使用 LZMA，已压缩字体、REVISION 和 RUNTIME 使用存储模式。发布前用接收端的解包函数验证 8 MiB 传输上限、16 MiB 展开上限、路径与代码体积。发布作业仍用 `unzip -p` 读取 REVISION。主节点 Python 需具备标准库 lzma 支持。

云端服务器使用[固定 CPU 节点](../overlays/cpu-demo/README.md)。接收程序将应用 Python 包和 SQL 放入按 Git SHA 命名的不可变 ConfigMap，网页放入主节点 /opt/traincloud/releases 下的对应版本目录。它依次更新 API、控制器和网页的 Pod 模板。新任务挂载控制器对应版本，已启动任务保留原版本。单副本网页切换时可能短暂不可用。

发布完成后检查 API 和数据库连通性、HTTPS 首页及 JS 文件内容。更新或检查报错会尝试恢复上个 Pod 模板。历史代码与静态文件留存供回滚使用，清理前须排除所有 Deployment、Job 及回滚版本仍引用的资源。数据库内容和迁移不会随应用回退，数据库变更应向后兼容并先备份。手动回退可将修复或 git revert 提交推送至 main，重新走完整流程。旧运行无法覆盖已更新的 main。

## 主节点维护

- GitHub 的云端服务器部署环境仅允许 `main` 分支使用。[发布工作流](../../.github/workflows/traincloud.yml) 的 `deploy` 作业将部署密钥映射为 `DEPLOY_KEY`，仅供 `tc-release` 账号使用。`HOST` 和 `KNOWN_HOSTS` 分别对应公网地址和经 Workbench 核实的 SSH 主机公钥。更换主节点时重核主机身份并更新两项变量。
- 主机由 root 持有 /usr/local/sbin/traincloud-receive（本目录 receive.py 的安装副本）、/opt/traincloud/releases 及发布账号的 authorized_keys。专用公钥限于 restrict 和固定命令，sudo 仅允许 /usr/bin/python3 -I /usr/local/sbin/traincloud-receive。SSH 只从标准输入传输 ZIP，接收端校验结构和运行时清单。不要给该账号通用 sudo 或交互密钥。
- 依赖文件发生变化会阻止应用发布。管理员验证控制面和工作镜像后，用已验证源码的 sha256sum requirements*.txt 刷新 /opt/traincloud/releases/RUNTIME，再重跑最新 main 工作流。
- K3s 清单、云网络、权限、基础镜像和接收程序本身由管理员单独更新。首次迁移到固定节点时同步安装本目录的 receive.py 并刷新 RUNTIME。重新应用 deploy/overlays/cpu-demo 后应重跑 main 工作流以恢复版本挂载。应用发布保留现有 Secret、数据库卷和产物卷。
