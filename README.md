# 鸿雁志愿服务平台

学生和活动负责人共用前台，审核员与技术管理员从后台办理。四类身份的常用入口如下。

| 身份 | 入口与主要操作 |
| --- | --- |
| 学生 | 从「活动发现」选择岗位或时段，在「我的参与」按活动查看各项结果、确认通知、核对本人时长和提交反馈。录取前撤回后每项可重新报名一次，录取后退出获批可申请恢复一次。 |
| 活动负责人 | 从「我的管理活动」编辑送审、交接团队和跨页处理报名。可沿用所选人员发通知、逐人登记现场情况，在「时长批次」按服务日只读核对名单。 |
| 审核员 | 从「待办」进入活动、时长、错账、异常与申诉队列。活动和时长审批后可选择查看下一条。核对档案、授权及交接时按账号和活动范围办理。 |
| 技术管理员 | 从「账号与角色」创建后台账号、管理角色和凭证，在「审计记录」核对变更。 |

产品需求文档在本地维护。仓库提供 OpenAPI 1.3.0 接口契约、两份 v1.5 导入模板和工程使用说明。[OpenAPI 契约](packages/contracts/openapi.yaml) · [导入模板](packages/contracts/templates/) · [三端界面规范](DESIGN.md) · [日程范围与分页](docs/timeline.md) · [页面截图](docs/ui-samples/README.md) · [工程协作约定](AGENTS.md)

## 账号与活动团队

- **本人改密**。在「我的 → 账号管理」输入原密码和新密码，选择「保存新密码」。新密码至少 8 个字符，同时包含英文字母和数字。保存成功后，本次登录继续有效，其他已登录会话须重新登录。
- **忘记密码或新账号首次领用**。普通学生及负责人的凭证可由授权老师办理，含后台角色的账号由技术管理员办理。办理人在「账号与角色」核对本人后，进入「账号安全」。旧账号先重置登录凭证，新建后台账号从待发放状态开始。办理人复制临时凭证、填写原因，确认签发成功后交给本人。领取人首次登录时设置自己的新密码。具体发放渠道由学院确认。
- **授权与交接**。老师按完整十位学号核对姓名，授予学生长期或限期负责人资格。主负责人再到具体活动添加协作者。接任人须为本活动中资格有效且具有登录凭证的协作者，交接后原主负责人成为协作者。原主负责人停用、凭证待发放或负责人角色失效时，后台可在「活动团队」勾选「仅看待接管活动」办理交接。收回角色后也可直接点「查看该账号待接管活动」，逐项确认接任人。

## 本地运行

准备 Node.js 24、pnpm 10.32.1 和 PostgreSQL 18.7。新建专用数据库，复制 [环境变量示例](apps/api/.env.example) 为 `apps/api/.env`，填写 `DATABASE_URL`。在仓库根目录运行以下命令。Windows PowerShell 可使用 `pnpm.cmd`。两个前端共用同一套构建命令。API 连接时核对实际库名和库标记。独立试用库在登录和业务页显示测试标识，导出文件名也注明测试用途。

```sh
pnpm install --frozen-lockfile
pnpm contracts:generate
pnpm db:generate
pnpm db:migrate
pnpm build
```

构建后的前后台分别位于 `apps/web/dist`、`apps/admin/dist`。API 入口为 `apps/api/dist/main.js`。保留完整 API 构建目录（含 Prisma 客户端及 `jobs/workbook-thread.js`）、工作区依赖和生成后的 `packages/contracts`。改动契约、模板或模型后重新生成并构建。两个站点都要把同源 `/api/v1` 转给同一 API，支持事件流、表单上传与网页深链接刷新。

迁移和普通启动均不创建体验账号或模拟活动。按用途选用以下入口，独立试用和本地体验使用不同数据库。

### 首位技术管理员

空账号库可通过本机控制台运行一次 `pnpm db:init-admin <登录账号> <姓名>`。用密码管理器生成 24–128 位随机临时凭证，限可见 ASCII 字符，须包含英文字母和数字。凭证只从标准输入读取。以下示例用受保护的单行文件传入，文件放在仓库外，使用后安全移除。

```sh
pnpm db:init-admin trial.root 测试管理员 < /path/to/private-input
```

命令在同一事务内创建长期技术管理员并记录审计，重复或并发执行不会再建账号。首次登录后台须改密。已有库从后台「账号与角色」办理新增和凭证签发。

### 独立试用

1. 每轮单独建库，例如 `hy_trial_r01`。由库所有者执行 `COMMENT ON DATABASE hy_trial_r01 IS 'hongyan:trial';`。核对连接指向该库，按上文迁移、构建并初始化首位技术管理员，账号须与下列测试账号错开。
2. 仅在需要模拟数据时执行 `pnpm trial:load hy_trial_r01`。命令要求库中只有初始化的管理员且尚无活动。它会创建测试学生 `9900000001`、三名有负责人资格的学生 `9900000002` 至 `9900000004`、审核员 `trial.teacher` 和兼任负责人的审核员 `trial.dual`。账号均待发放，由技术管理员逐人签发临时凭证。只用合成资料，一人一号。
3. 执行 `pnpm trial:start hy_trial_r01`。同一进程运行编译后的 API 和两个 HTTPS 预览入口。前台 `https://127.0.0.1:4173`、后台 `https://127.0.0.1:4174` 均通过同源 `/api/v1` 转发到 `127.0.0.1:3100`，支持深链接刷新、名单实时更新和文件上传。使用自签证书，仅供本机演练。不同身份用独立浏览器配置文件，端口不能隔离 Cookie。
4. 读书角活动用于整项报名与回执。开放日使用两个相邻时段的岗位，审核通过即可多岗报名。巡查已有两名录取者，仅一人列入时长表，可核对另一人，在后台重试一条失败的时长通知并检查学生收件箱。通知只写站内，导出文件名以“【测试】”开头。
5. **重置会清空本轮全部业务数据，包括管理员、审计、会话、作业、附件和导出文件。** 先保留所需证据和备份，停止服务并断开其他连接，再执行 `pnpm trial:reset hy_trial_r01`。命令核对实际库名、库标记和本轮装载记录，保留迁移并复位活动编号序列。重开时重新初始化、装载并逐人签发新凭证。

### 本地开发与体验

在三个终端分别运行 `pnpm dev:api`（127.0.0.1:3000）、`pnpm dev:web`（localhost:5173）和 `pnpm dev:admin`（localhost:5174）。默认使用 HTTP，Safari 手动登录时为两个前端设置 `HY_LOCAL_HTTPS=1` 并使用 HTTPS。

开发、体验和独立试用共用[本机地址设置](apps/api/src/local.ts)。在各启动终端导出相同的 `PORT`（API）、`HY_WEB_PORT`（前台）、`HY_ADMIN_PORT`（后台）和 `DEMO_LAUNCHER_PORT`（体验入口）即可覆盖各自的默认端口。只需设置要改的项目。`HY_LOCAL_HOST` 可将本轮服务统一绑定到 `localhost`、`127.0.0.1` 或 `::1`。一键启动可在 `.local/env.sh` 中导出相同设置。使用 `.local/pgdata` 时，启动器按 `DATABASE_URL` 的回环地址和端口启动本地 PostgreSQL。数据库连接和体验凭证仍分别配置，独立试用始终使用 HTTPS 前后台。

本机体验库在 `apps/api/.env` 中用 `HY_DEMO_DATABASE` 指定准确库名。首次体验时分别设置 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，两者均至少 12 个字符且互不相同，运行 `pnpm --filter @hongyan/api db:seed`。学生 `0000000001`、负责人 `0000000002` 首登使用学号后六位，审核员 `demo.teacher` 和技术管理员 `demo.admin` 使用各自的密码。已有体验账号可用 `pnpm --filter @hongyan/api db:seed --existing-accounts` 补齐场景，保留原凭证、活动日期和办理进度。

多角色体验可运行 `pnpm demo:open` 并访问 `http://127.0.0.1:5180`。身份选择页为各账号打开独立窗口。体验账号自行改密后，直接打开对应前端，使用新密码登录。

macOS 完成首次配置后，可在 `.local/demo.env` 写入建种时的 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，双击 [一键启动.command](一键启动.command)。脚本核对本仓库进程和启动指纹，复用就绪服务。重启 API 时重新生成接口和 Prisma 客户端，并向开发库应用待执行的迁移。

### 数据库基线

新库运行 `pnpm db:migrate` 会执行 [初始化迁移](apps/api/prisma/migrations/000000000000_baseline/migration.sql) 及后续增量。本机体验和独立试用分别通过 `db:seed` 和 `trial:load` 装载。

异常登记随[统一登记迁移](apps/api/prisma/migrations/202612020001_unify_incidents/migration.sql)切换。迁移移除旧出勤表，其中的现场登记按本次清理约定删除。已有正式异常沿用原编号、核实结果、申诉和时长关联。前后台与 API 同版更新，旧活动页面链接自动转到「异常登记」。

报名次数限制随[增量迁移](apps/api/prisma/migrations/202612010001_registration_reapplication_limit/migration.sql)生效。升级现有库时，先停止旧 API 的报名写入，再执行迁移并启用新版 API。迁移按同一条报名的版本顺序回填已成功重报的记录。恢复申请次数由现有申请历史判定。若回退应用版本，请保留次数字段和历史记录，待新版恢复后再开放报名写入。

旧迁移链上有数据的库，首次切换按以下顺序办理。

1. 停止 API 和后台任务，用 PostgreSQL 18 的 `pg_dump` 备份，并用 `pg_restore` 在独立库验证恢复。先在副本走通以下步骤，再对停写的目标库操作。
2. 在过渡版本 `91e87dd` 运行 `pnpm db:migrate`，核对 38 项迁移成功，并对照备份核验业务记录和编号序列。遇到非空退役字段或无法匹配学生的时长预览时，按迁移报告的记录核对数据。
3. 在仍停写的目标库执行以下一次性 SQL，把旧版已就绪的学生名单排入重新校验队列。旧预览的原值可能无法区分“省略学院列”和“学院列留空”。新版 API 启动后会从批次原文件重建预览，审核员刷新后再确认。

   ```sql
   UPDATE student_import_batch
   SET status = 'validating', version = version + 1, updated_at = CURRENT_TIMESTAMP
   WHERE status = 'ready';
   ```

4. 切回基线版本，确认业务结构与空库基线等价后，运行 `pnpm --filter @hongyan/api exec prisma migrate resolve --applied 000000000000_baseline` 登记基线，保留原迁移记录。最后运行 `pnpm db:migrate` 并恢复服务。停写期间核验失败时，恢复已验证的备份并切回升级前版本。后续升级直接运行 `pnpm db:migrate`。

## 开发检查

按角色验证业务时，先查看[测试环境验收清单](docs/acceptance.md)。运行自动回归前，完成本地配置并在仓库根目录执行下列命令。数据库与浏览器回归使用独立测试库，连接账号须有建库权限。

```sh
pnpm typecheck
pnpm build
pnpm --filter @hongyan/api test:offline
pnpm --filter @hongyan/api test:database
pnpm --filter @hongyan/api test:pages
```

只做页面回归时可直接运行 `pnpm test:pages`，该命令会先构建。浏览器可使用本机 Chrome 或 Edge，也可用 `pnpm exec playwright-core install chromium` 安装 Chromium。单个或多份用例用 `pnpm --filter @hongyan/api test:file test/notice-flow.test.mjs`，同一命令可追加文件名。它会先编译一次 API。

`pnpm typecheck:frontend` 统一核对两个前端、共享组件、Vite 配置和契约。页面 CI 用这条命令配合 `pnpm test:pages`，API 只编译一次。PR 的「基础检查」汇总数据库和页面两个作业的结果。[测试命令](apps/api/package.json) · [CI 配置](.github/workflows/pr-ci.yml)

自动化回归和本机体验默认依次尝试 Chromium、Edge、Chrome。可设置 `HY_BROWSER=chrome`、`HY_BROWSER=msedge` 或 `HY_BROWSER=chromium` 固定浏览器。Safari 通过 HTTPS 手动检查，单独记录设备、版本与结果。

核对[会话与权限](apps/api/src/auth/session.guard.ts)时，先让一个窗口退出，再为同一账号授予新角色。旧会话及其在途请求不能使用后授的角色。只读请求可在同一处理入口合并查询，按每个会话分别匹配身份。写请求单独校验 CSRF，业务事务在获锁后再次核对原会话与角色。[会话交错回归](apps/api/test/account-lifecycle.test.mjs)

核对[活动详情](apps/api/src/activities/public.controller.ts)时，可让已录取、待处理和未报名的学生同时打开同一活动。公开详情按活动合并同一轮事件循环内已到达的读取，每组最多 64 名不同学生。查询开始前即关闭本组，各请求只用本人的报名、入群信息和答卷，独立生成响应编号。本人范围单独查询，报名后再次读取使用新快照。[并发与问卷回归](apps/api/test/recruitment.test.mjs)
