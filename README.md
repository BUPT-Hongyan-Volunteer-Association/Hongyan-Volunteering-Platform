# 鸿雁志愿服务平台

学生和活动负责人共用前台，审核员与技术管理员从后台办理。四类身份的常用入口如下。

| 身份 | 入口与主要操作 |
| --- | --- |
| 学生 | 在「活动发现」选报岗位或时段、填写问卷，在「我的报名」查看结果。录取前撤回后可按原项重新报名一次，录取后退出获批可申请恢复一次。在「通知」确认回执，从报名详情查本次活动记录，从「我的」查个人违规、时长和反馈。 |
| 活动负责人 | 从「我的管理活动」进入活动工作区，编辑送审、维护团队、跨页选择报名记录、办理异常登记和通知回执。从「时长管理」核对批次、台账、修复及反馈。 |
| 审核员 | 从「待办」进入活动和时长审核、异常审核及申诉。从「学生档案」批量建档、查个人台账，按授权办理账号与活动交接。 |
| 技术管理员 | 从「账号与角色」创建后台账号、管理角色和凭证，在「审计记录」核对变更。 |

产品需求文档 v1.3.13 在本地维护。仓库提供接口契约、两份 v1.5 导入模板和工程使用说明。[OpenAPI 契约](packages/contracts/openapi_v1.2.5.yaml) · [导入模板](packages/contracts/templates/) · [三端界面规范](DESIGN.md) · [日程范围与分页](docs/timeline.md) · [页面截图](docs/ui-samples/README.md) · [工程协作约定](AGENTS.md)

## 账号与活动团队

- **本人改密**。在「我的 → 账号管理」输入原密码和新密码，选择「保存新密码」。新密码至少 8 个字符，同时包含英文字母和数字，不能使用常见弱密码、连续或重复的字符，也不能包含用户名、学号或姓名，且须与当前密码不同。保存成功后，本次登录继续有效，其他已登录会话须重新登录。
- **忘记密码或新账号首次领用**。普通学生及负责人的凭证可由授权老师办理，含后台角色的账号由技术管理员办理。办理人在「账号与角色」核对本人后，进入「账号安全」。旧账号先重置登录凭证，新建后台账号从待发放状态开始。办理人复制临时凭证、填写原因，确认签发成功后交给本人。领取人首次登录时设置自己的新密码。具体发放渠道由学院确认。
- **授权与交接**。老师按完整十位学号核对姓名，授予学生长期或限期负责人资格。主负责人再到具体活动添加协作者。接任人须为本活动中资格有效且具有登录凭证的协作者，交接后原主负责人成为协作者。原主负责人停用、凭证待发放或负责人角色失效时，后台可在「活动团队」勾选「仅看待接管活动」办理交接。

## 本地运行

1. 准备 Node.js 24、pnpm 10.32.1 和 PostgreSQL 18.7（18 系列）。启动数据库并创建开发库，将 [环境变量示例](apps/api/.env.example) 复制为 `apps/api/.env`，填写 `DATABASE_URL`。
2. 在仓库根目录依次运行以下命令。Windows PowerShell 可使用 `pnpm.cmd`。

   ```sh
   pnpm install --frozen-lockfile
   pnpm contracts:generate
   pnpm db:generate
   pnpm db:migrate
   pnpm build
   ```

3. 首次体验时，在终端分别设置 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，两者均至少 12 个字符且互不相同，运行 `pnpm --filter @hongyan/api db:seed` 创建示例账号和活动。学生 `0000000001`、负责人 `0000000002` 首登使用学号后六位，审核员 `demo.teacher` 和长期技术管理员 `demo.admin` 分别使用各自的密码。已有账号沿用原凭证。三项体验活动分别是可报名的「校园读书角整理」、待审的「校园开放日引导」和已入账的「校园无障碍路线巡查」。初始化日期按北京时间计算。已迁入体验账号的本地库可运行 `pnpm --filter @hongyan/api db:seed --existing-accounts` 补齐场景，再次运行沿用原日期和办理进度。
4. 在三个终端分别启动服务。

   | 服务 | 命令 | 本机地址 |
   | --- | --- | --- |
   | API | `pnpm dev:api` | `127.0.0.1:3000` |
   | 学生与负责人端 | `pnpm dev:web` | `http://localhost:5173` |
   | 审核后台 | `pnpm dev:admin` | `http://localhost:5174` |

可直接用浏览器访问前端。Safari 手动登录时，启动前为两个前端设置 `HY_LOCAL_HTTPS=1`，通过 HTTPS 访问。多角色体验可运行 `pnpm demo:open` 并打开 `http://127.0.0.1:5180`。身份选择页为各账号打开独立窗口。体验账号自行改密后，直接打开对应前端，使用新密码登录。

macOS 完成首次配置后，可在 `.local/demo.env` 写入建种时的 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，双击 [一键启动.command](一键启动.command)。更新代码后再次双击即可。脚本核对正在运行的本仓库 API 与当前源码、接口契约和数据库迁移，版本一致时复用。需要重启时会重新生成接口和 Prisma 客户端，并向开发库应用待执行的迁移。

### 数据库基线

新库运行 `pnpm db:migrate` 会执行 [初始化迁移](apps/api/prisma/migrations/000000000000_baseline/migration.sql) 及后续增量。示例账号和活动由 `db:seed` 单独创建。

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

只做页面回归时可直接运行 `pnpm test:pages`，该命令会先构建。浏览器可使用本机 Chrome 或 Edge，也可用 `pnpm exec playwright-core install chromium` 安装 Chromium。单模块命令见 API 包的 `scripts`。PR 的「基础检查」汇总数据库和页面两个作业的结果。[测试命令](apps/api/package.json) · [CI 配置](.github/workflows/pr-ci.yml)

跨浏览器复查可在页面测试命令前指定 `HY_BROWSER=chromium`、`HY_BROWSER=firefox` 或 `HY_BROWSER=webkit`，每次使用一个已安装的引擎。上传重试用例由浏览器原生发送工作簿，收到首次受理响应后再模拟页面丢失结果。

核对[会话与权限](apps/api/src/auth/session.guard.ts)时，先让一个窗口退出，再为同一账号授予新角色。旧会话及其在途请求不能使用后授的角色。只读请求可在同一处理入口合并查询，按每个会话分别匹配身份。写请求单独校验 CSRF，业务事务在获锁后再次核对原会话与角色。[会话交错回归](apps/api/test/account-lifecycle.test.mjs)

核对[活动详情](apps/api/src/activities/public.controller.ts)时，可让已录取、待处理和未报名的学生同时打开同一活动。公开详情按活动合并同一轮事件循环内已到达的读取，每组最多 64 名不同学生。查询开始前即关闭本组，各请求只用本人的报名、入群信息和答卷，独立生成响应编号。本人范围单独查询，报名后再次读取使用新快照。[并发与问卷回归](apps/api/test/recruitment.test.mjs)
