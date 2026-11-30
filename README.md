# 鸿雁志愿服务平台

| 角色 | 常用入口 |
| --- | --- |
| 学生 | 从「活动发现」选报岗位或时段、填写活动问卷，在「我的报名」查看本人答卷和各项结果、办理退出与恢复。「活动日程」可查服务日期和本人录取项。在「通知」确认回执，在「我的」查时长、反馈漏记或错账、进入「账号管理」改密。「本人记录与反馈」可查报名限制状态、查看本人已确认的异常并申诉。 |
| 活动负责人 | 在「新建活动 → 参与与录取」设置整批或分批报名、录取和候补名额，按需编辑问卷后送审。在「报名名单」按岗位、时段和答卷筛选，可跨页选择最多 100 条记录统一作出决定。退出与恢复在活动工作区审批。按服务日期登记现场异常，从「现场人员记录 → 异常记录」独立上报待核实事实，向指定名单发布通知并跟进回执，在「时长批次」导入工作簿、核对预览、修正重传或送审。主负责人还可在活动团队维护成员、办理交接。 |
| 审核员 | 审批活动、修订和时长批次，处理错账修复及申诉。在「异常复核」核实事实或撤销已确认记录。从「学生档案 → 导入学生名单建档」批量建档，在「学生档案」查人，在「账号与角色」办理普通学生的负责人授权和凭证重置，在「活动团队」维护成员和接管活动。支持按授权范围导出记录、查询审计。 |
| 技术管理员 | 在「账号与角色」按角色、状态查找账号，创建后台账号、调整高权限角色，办理启停和凭证重置。 |

[发布、问卷与录取](DESIGN.md#活动发布与报名) · [活动日程与验收用例](docs/timeline.md) · [三端界面规范](DESIGN.md) · [页面截图](docs/ui-samples/README.md) · [工程协作约定](AGENTS.md) · [OpenAPI 契约](packages/contracts/openapi_v1.2.5.yaml) · [导入模板](packages/contracts/templates/)

## 账号与活动团队

- **本人改密**。在「我的 → 账号管理」输入原密码和新密码，选择「保存新密码」。新密码至少 8 个字符，同时包含英文字母和数字。保存成功后，本次登录继续有效，其他已登录会话须重新登录。
- **忘记密码或新账号首次领用**。普通学生及负责人的凭证可由授权老师办理，含后台角色的账号由技术管理员办理。办理人在「账号与角色」核对本人后，进入「账号安全」。旧账号先重置登录凭证，新建后台账号直接从待发放状态开始。办理人复制临时凭证、填写原因，确认签发成功后交给本人。领取人首次登录时设置自己的新密码。具体发放渠道由学院确认。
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

可直接用浏览器访问前端。Safari 手动登录时，启动前为两个前端设置 `HY_LOCAL_HTTPS=1`，通过 HTTPS 访问。多角色体验可运行 `pnpm demo:open` 并打开 `http://127.0.0.1:5180`。身份选择页会为各账号打开独立窗口，Chromium、Chrome 和 Edge 会最大化并保留标签栏和地址栏，Firefox 与 WebKit 可手动调整。体验账号自行改密后，直接打开对应前端，使用新密码登录。

macOS 完成首次配置后，可在 `.local/demo.env` 写入建种时的 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，双击 [一键启动.command](一键启动.command)。脚本复用已就绪的服务，每次新启动 API 前重新生成接口和 Prisma 客户端，并向开发库应用待执行的迁移。

### 数据库基线

新库运行 `pnpm db:migrate` 会执行 [初始化迁移](apps/api/prisma/migrations/000000000000_baseline/migration.sql) 及后续增量。示例账号和活动由 `db:seed` 单独创建。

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

在仓库根目录运行 `pnpm typecheck` 检查类型，运行 `pnpm test:pages` 构建并执行浏览器回归。页面回归和身份选择页均可使用已安装的 Chrome 或 Edge。[页面回归入口](apps/api/test/pages.test.mjs) · [问卷与分批报名用例](apps/api/test/recruitment-form-pages.test.mjs) · [时长办理用例](apps/api/test/hour-ledger-pages.mjs) · [建档页面用例](apps/api/test/student-import-pages-fixture.mjs)

[第 17 章性能验收](docs/performance-acceptance.md)提供独立库冒烟、常规、突发和两类导入的复测命令。

本地与 CI 共用三组入口。运行 `pnpm build` 后，在 `@hongyan/api` 下用 `test:offline`、`test:database`、`test:pages` 分别运行离线、数据库与浏览器回归。

单项 API 测试使用 `pnpm --filter @hongyan/api <脚本名>`。页面回归和下表的数据库回归会创建独立测试库，数据库账号须有建库权限。

| 检查内容 | 脚本名 |
| --- | --- |
| 本地离线检查 | `test:accounts`（体验账号）、`test:hour-workbook`（工作簿解析）、`test:hour-preview`（逐行预览） |
| 活动与人员流程 | `test:flow`（活动、招募、现场异常、账号生命周期与团队交接）、`test:timeline`（日程）、`test:notice`（通知与回执） |
| 建档、时长与导出 | `test:students`（建档导入）、`test:hour-ledger`（时长审批与入账）、`test:exports`（业务导出与审计） |

账号与团队验收先运行 `pnpm --filter @hongyan/api test:flow`，再运行 `pnpm test:pages`。接口用例验证授权到期、并发交接、最后一名长期管理员保护，以及自行改密后旧重置表单返回版本冲突。页面用例从学生、主负责人、协作者和后台入口验证改密、授权、交接和接管。[账号生命周期](apps/api/test/account-lifecycle.test.mjs) · [活动团队](apps/api/test/account-teams.test.mjs) · [账号页面回归](apps/api/test/accounts-pages.test.mjs)
