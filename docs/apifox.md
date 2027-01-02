# TrainCloud 的 Apifox 使用与同步指南

团队在 Apifox 的 **CloudComputing** 项目（ID `9165743`）查接口、调试请求和阅读说明。项目采用 [Git 托管的 OpenAPI 文件模式](https://docs.apifox.com/9330582m0)，仅跟踪 [GitHub 的 main 分支](https://github.com/LynxPeng/CloudComputing/tree/main)，该分支也是 Apifox 的默认分支。阅读公开仓库无需登录，进入 Apifox 团队项目需要对应的项目权限。

## 第一次联调

Specs 的 API Overview 列出本机直连、WSL 本地部署和云端服务器三个入口，本机直连排在首位。调试时仍须核对当前环境的前置 URL。全局安全认证使用登录返回的 Cookie，受保护接口默认继承。健康检查、注册挑战、注册、重发、激活、确认换绑、登录和退出显式使用 `security: []`。这些操作仍会检查各自的请求头、证明或一次性令牌。

1. 打开 CloudComputing，在左上角分支选择器选 **main**。进入「接口管理」，在「文档」阅读使用说明，在「TrainCloud」按业务目录选择接口。需要查看规范原文时打开左侧「Specs」。
2. 在右上角选择下表中已配置的环境。接口路径自带 `/api`，前置 URL 无需追加路径。选择本地环境前先启动对应服务和端口转发。默认的 Mock 环境适合查看模拟结果，验证登录和权限要用真实服务。
3. 在所选环境中创建 `email`、`password`，只填写个人本地值。使用 TrainCloud 的测试账号。Apifox 登录凭据仅供访问 Apifox 项目。

| 连接目标 | 前置 URL | 使用条件 |
| --- | --- | --- |
| WSL 本地部署 | `http://127.0.0.1:18088` | 已运行 [本机启动脚本](../deploy/local/start-project.ps1)，18089 是工作台页面端口 |
| 手动转发 API | `http://127.0.0.1:8000` | 在本地集群运行 `kubectl -n traincloud port-forward svc/traincloud-api 8000:8000` 并保持终端打开 |
| 云端服务器 | `https://101.200.144.116` | 使用 [运维交接中的当前 HTTPS 入口](cloud-operations.md#访问与证书)，先做只读检查 |

在「TrainCloud → 登录与会话」打开 `Login`，发送 `POST /api/auth/login`。选择 JSON 请求体，同时提供 `X-TrainCloud-Request: 1` 和 `X-TrainCloud-Portal: user`。前者用于所有写请求，后者用于选择会话。管理员将入口改为 `admin`。

```json
{
  "email": "{{email}}",
  "password": "{{password}}"
}
```

缺少入口返回 422。登录返回 200 后，在 [Cookie 管理器](https://docs.apifox.com/create-and-send-cookie) 确认同一主机下有 `traincloud_user_session` 或 `traincloud_admin_session`。保持相同环境，依次发送以下请求。不要把实际密码、Cookie、令牌或带凭据的截图保存为共享示例。

验证双入口时，分别携带 `X-TrainCloud-Portal: user` 和 `X-TrainCloud-Portal: admin` 登录对应角色，确认 `traincloud_user_session` 和 `traincloud_admin_session` 同时存在。后续请求和退出沿用对应请求头。退出其中一个入口后，用两个入口分别请求 `/api/auth/me`，已退出的一端应返回 401，另一端仍返回 200。

| 请求 | 预期结果 |
| --- | --- |
| `GET /api/auth/me` | 200，返回当前账号的 `id`、`email`、`username` 和 `role` |
| `GET /api/overview` | 200，返回工作台汇总 |
| `GET /api/tasks` | 200，返回有权查看的任务，空列表也有效 |
| `POST /api/auth/logout` | 204，随后再次请求 `/api/auth/me` 应返回 401 |

遇到 401 时，检查是否混用了 `localhost` 和 `127.0.0.1`、是否将 Secure Cookie 发往 HTTP，以及实际发出的 Cookie 中有无未解析的 `{{apiKey}}`。若鉴权模板重复注入 Cookie，在当前调试请求中关闭该项，保留 Cookie 管理器自动发送的会话。遇到 403 时，先读 `detail`，区分缺少请求头与账号权限不足。云端服务器的 Web 网关仅转发 `/api/`，检查 FastAPI 的 `/docs`、`/openapi.json` 或 `/healthz` 请直连 API 服务。

## 注册与个人资料联调

用独立的测试邮箱在普通用户页完成注册。先检查 `GET /api/auth/registration-challenge` 返回 `parameters` 和 `signature`，再由浏览器的 ALTCHA 组件完成验证。把组件返回的 Base64 `payload` 作为 `captcha_token`，有效期 120 秒，重复使用返回 400。`POST /api/auth/register` 要求邮箱、密码（9 至 128 个字符）和证明，用户名可选。初次提交需通过人机验证。保留 204 响应设置的 `traincloud_resend` Cookie，60 秒后向 `POST /api/auth/resend` 仅提交原 `email`。新邮件发送成功时旧链接立即失效，截止时间仍以首次注册返回的 `X-Registration-Expires` 为准。遇到 429 按 `Retry-After` 等待。在 30 分钟内打开邮件链接，页面自动向 `POST /api/auth/activate` 提交 `{"token":"…"}`。返回 201 后使用邮箱和注册时的密码登录。不要在共享示例保存证明或邮件令牌。

登录后用 `PATCH /api/auth/me` 改名，再用 `GET /api/auth/me` 核对账号 ID 未变。邮箱换绑和密码更新会使原会话失效。409 表示邮箱或用户名已占用，410 表示链接无效或超时，503 表示服务配置或外部调用不可用。配置和管理员开通见 [账户与登录 API](../README.md#账户与登录-api)。

## 修改接口和说明

| 改动 | 同步维护的文件 |
| --- | --- |
| 路径、请求参数、响应、鉴权或上传格式 | [后端路由](../traincloud/api.py)及其引入的路由模块、[OpenAPI 规范](../reference/TrainCloud.openapi.json)、相关测试和前端调用 |
| 页面如何组合接口、错误如何处理 | [前后端交接](frontend-backend-handoff.md) |
| Hub 资产导入、训练参数、曲线查询 | [训练配置](huggingface-training-api.md)和[训练监测](training-metrics-api.md) |

1. 在开发分支修改实现和规范。用本地 FastAPI 的 `/openapi.json` 比对变更，保留仓库规范中的中文业务分组、Cookie 鉴权、写请求头及二进制上传下载格式。部分响应的 Schema 仍为空，补充字段时对照实现与真实响应。
2. 运行相关测试，检查 `git diff -- reference/TrainCloud.openapi.json docs/`。将实现、规范和说明一起提交评审。当前 CI 不会重新生成规范，直接覆盖为 FastAPI 原始输出会丢失上述补充信息。
3. 合入 `main` 后，Git Webhook 通知 Apifox 拉取规范和文档。无须再执行 `apifox import` 或为每个开发分支建立跟踪。GitHub Actions 同时执行[测试与云端服务器发布](../deploy/ci/README.md)，两条流程独立。只改文档也会触发发布。
4. 在「项目设置 → Git & Branches」核对仓库、Webhook 状态和 `main` 的提交。点该行「… → 查看日志」，分别检查 OpenAPI 和 Markdown。再打开变更的接口及文档核对实际内容。若提交落后，在确认远端已有目标文件后选择「重新同步」。

## 自动回归

仓库内集合已覆盖队列草稿、批量追加、保留引用的编辑、移除保护和显式启动。客户端在 `POST /api/experiments` 或追加任务后需再请求 `POST /api/experiments/{experiment_id}/start`，才可等待运行结果。合入 main 后按下文核对新接口、分支和提交 SHA。

2026-12-29 已备份并更新 8 个团队场景。场景按用户或管理员入口发送请求头，03 在追加任务后显式启动队列，04 按预置数据的第一个游标 `after=1` 查询下一页。本机隔离回归通过 105 个请求、165 条断言，结合辅助测试覆盖 74 个接口操作。Git 同步不会改写这些手动步骤，后续接口变更仍需单独核对团队场景。

在 CloudComputing 的 `main` 分支，打开「接口管理 → 具体接口 → 测试用例」查看单个请求、输入参数和断言。在「自动化测试 → 测试场景」查找“后端 01”至“后端 08”，按业务流程执行。保存用例不会自动启动测试。

**运行前请选「手动转发 API」环境**，地址为 `http://127.0.0.1:8000`。使用测试库和专用用户。场景会创建资产、任务与用户，场景 07 会修改密码。请勿连接云端服务器或生产环境。Mock 只返回示例，不能验证数据库写入、权限和状态变化。

| 场景及 ID | 验证内容 | 运行条件 |
| --- | --- | --- |
| 01 · 9186891 | 健康检查、未登录访问、注册参数、无效链接 | 无需账号，启用注册服务 |
| 02 · 9186889 | 登录、工作台、四种训练参数、管理员权限与退出 | 普通用户 |
| 03 · 9186890 | 数据集上传、版本、实验队列和跨账号隔离 | 普通用户和另一位用户 |
| 04 · 9186892 | 训练、检查点、指标、重试、取消和报告下载 | 使用仓库脚本准备指定的模型、数据和任务 |
| 05 · 9186893 | 七阶段批量实验顺序、Hub 导入与进度 | 测试库，关闭任务调度 |
| 06 · 9186896 | 管理员开户、重复邮箱、集群和奖励插件 | 测试管理员，允许上传奖励源码 |
| 07 · 9186897 | 用户名、换绑邮件、改密与会话失效 | 一次性用户和隔离收件箱 |
| 08 · 9186898 | 模型包校验、跨用户产物及输入权限 | 两位用户和预置任务 |

### 运行完整后端回归

仓库集合会从 `GET /api/examples` 提取模型版本摘要，调用 `POST /api/examples/{example_id}/use` 并核对资产来源。两种运行模式还会在隔离库登记 Tiny Shakespeare，验证数据版本和摘要。详见[示例接口](frontend-backend-handoff.md#官方示例)。

在项目根目录激活项目 Conda 环境，使用 Node.js 24、可创建 schema 的本机 PostgreSQL 测试库。连接串仅设置在本机。以下是 PowerShell 示例。

```powershell
conda activate ./.conda
python -m pip install -r requirements-control.txt httpx==0.28.1 pydantic==2.14.3
npm --prefix tests/functional ci
$env:TRAINCLOUD_TEST_DATABASE_URL = 'postgresql://postgres@127.0.0.1:5432/traincloud_test'
python tests/functional/run.py --cloud
```

`--cloud` 使用已登录 Apifox CLI 的账号读取团队场景。保持本机 8000 端口空闲。脚本会启动本机 API，为每个场景新建独立的数据库 schema、账号和临时文件，按场景传入变量并检查执行报告。测试结束后清理。无需前端、正式邮箱或线上账号。

去掉 `--cloud` 可运行仓库内的 Apifox CLI 集合，适用于无需 Apifox 登录的公开仓库 CI。两种模式都检查后端每个接口操作至少有一次成功响应。云端场景与仓库集合分别维护，修改断言后需分别复测。场景内通过手动同步方式导入的步骤不会随单接口用例自动更新。

### 单独调试

- 普通账号填 `tc_email`、`tc_password`，第二账号填 `tc_other_email`、`tc_other_password`，管理员填 `tc_admin_email`、`tc_admin_password`。新建账号、换绑邮箱和新密码分别用 `tc_create_email`、`tc_change_email`、`tc_new_password`。只填个人本地值，使用客户端 Cookie 管理器。
- `tc_raw`、`tc_queue`、`tc_first`、`tc_second`、`tc_task`、`tc_resumed`、`tc_pipeline` 和 `tc_imp` 由前序步骤提取。训练场景需要预置的 `tc_dataset`、`tc_model`、`tc_checkpoint`、`tc_report`、`tc_run` 和 `tc_failed_task`，优先使用脚本运行。
- 8 个云端场景复用 89 条单接口用例。另 6 条需要一次性数据。TC097 使用 `tc_signup_email` 和新鲜的 `tc_captcha` 注册，TC101 检查冷却期，TC100 在冷却后重发，TC098 使用最新邮件的 `tc_activation` 激活，TC099 使用换绑邮件的 `tc_confirmation` 确认，TC102 选择本地模型包 `tc_model_file`。自动回归通过独立后端请求覆盖这些流程，在隔离测试库调整发信时间来验证冷却和重发。
- 每个场景检查 HTTP 状态码及相应业务字段。401 检查当前登录账号和会话，403 检查角色及写请求头，429 检查同一用户的登录或重发次数。测试不设置严格的吞吐和延迟指标。

### GitHub Actions

[工作流](../.github/workflows/traincloud.yml) 中的 `apifox` 作业在 PR、`main` 和 `codex/**` 推送时执行[仓库集合](../tests/functional/collection.py)，比对 FastAPI 与 OpenAPI 规范，检查请求和断言有没有漏跑。

推送或手动运行 `main` 时，独立的 `apifox-team` 作业在隔离的本机服务上执行全部 8 个团队场景。团队场景需为登录、后续请求和退出指定对应的 `X-TrainCloud-Portal`。新建任务需使用 `config.shape`，原始指标按 `next_cursor` 向后翻页。在 Actions 日志中搜索 `Scenario` 查看每个场景的请求数和断言数。两个 Apifox 作业都通过才允许发布。

七阶段成功用例中的 GRPO 必须显式提供奖励，例如 `"config":{"rewards":[{"type":"unique_characters"}]}`。仓库集合覆盖省略奖励、权重全零和非法数据划分的 422。团队场景与仓库集合分开维护，合入前核对团队的批量请求和[恢复条件](frontend-backend-handoff.md#任务准入和恢复2027-01-02)。

在 GitHub 仓库 Settings → Environments → `apifox-ci` 中仅允许 `main` 分支，并将访问令牌保存为环境密钥 `APIFOX_ACCESS_TOKEN`。PR 不使用此密钥。密钥缺失或登录失败时，团队场景作业会失败。轮换时优先使用仅有测试所需权限的 CI 账号。

测试使用预置训练任务和模型文件验证接口与持久化。另一个 `backend` 作业用 CPU 真实执行[七阶段微型训练](../tests/verify_training_worker.py)，检查恢复权重、GRPO 更新、评估和导出重载。外部邮件投递、Hub 实际下载、Kubernetes 调度、GPU 并发及 MLflow 归档需在对应环境做[集群验收](../README.md#自动回归与集群验收)。

## 用 CLI 核对同步

需要批量核对时，按 [官方安装指南](https://docs.apifox.com/install-and-run-cli) 安装 CLI。在 PowerShell 中执行以下命令。已安装并登录的成员可以从 `apifox whoami` 开始。

```powershell
npm install -g apifox-cli
apifox login
apifox whoami
apifox project list
```

在仓库根目录运行。以下命令从 [项目配置](../.apifox/settings.json) 读取 ID，核对唯一的活动分支同时是 Apifox 主分支和 Git 的 `main`，再按分支名查询资源。切勿将访问令牌写进项目配置。

```powershell
$project = (Get-Content .apifox/settings.json -Raw | ConvertFrom-Json).projectId
$branches = apifox branch list --project $project --type all | ConvertFrom-Json
$active = @($branches.data | Where-Object { !$_.isArchived })
if (!$branches.success -or $active.Count -ne 1 -or !$active[0].isMain -or
    $active[0].name -ne 'main' -or $active[0].gitSyncState.gitBranchName -ne 'main' -or
    $active[0].gitSyncState.remoteDeletedAt) { throw '请检查 Git & Branches 中的 main 跟踪设置' }
$branch = 'main'
$active[0].gitSyncState | Select-Object gitBranchName, syncStatus, lastSyncedCommitSha
git ls-remote origin refs/heads/main
apifox endpoint list --project $project --branch $branch --path-contains /api/auth
apifox schema list --project $project --branch $branch
apifox doc list --project $project --branch $branch
```

对照 `lastSyncedCommitSha` 和远端 SHA。若日志与目录数量不符，用上一步返回的文档 ID 读正文，再与**相同提交**的文件比对。下面以交接文档为例，在仓库根目录继续运行。

```powershell
$docs = apifox doc list --project $project --branch $branch | ConvertFrom-Json
$doc = $docs.data | Where-Object name -eq 'TrainCloud 前后端交接文档'
if (@($doc).Count -ne 1) { throw '请先核对文档名称和 ID' }
$item = apifox doc get $doc.id --project $project --branch $branch | ConvertFrom-Json
if (!$item.success) { throw '读取文档失败' }
$sha = $active[0].gitSyncState.lastSyncedCommitSha
git fetch origin main
$source = git show "${sha}:docs/frontend-backend-handoff.md"
if ($LASTEXITCODE -ne 0) { throw '本地无法读取该提交的文件' }
($source -join "`n").Trim() -ceq ($item.data.content -replace "`r`n", "`n").Trim()
```

最后一行输出 `True` 表示忽略换行格式和首尾空白后正文一致。若为 `False`，先核对分支 ID、同步提交和文档路径，再决定是否重新同步。应用是否已上线另查 [GitHub Actions](https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml)。
