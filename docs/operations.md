# 运行与维护

| 用途 | 数据库 | 首次准备 | 启动方式 |
| --- | --- | --- | --- |
| [本机体验](#本机体验) | 本机体验库 | 装载体验账号与活动 | 三个开发服务，可加身份选择页 |
| [独立试用](#独立试用) | 每轮新建专库 | 标记库、初始化管理员、按需装载 | `trial:start` 同时启动三个服务 |
| [空库启用](#首位技术管理员) | 新业务库 | 只初始化管理员 | [部署构建产物](#部署) |

新库按 [README](../README.md#本地运行) 安装、迁移和构建。切换库前检查终端是否已有 `DATABASE_URL` 覆盖 `apps/api/.env`。凭证、连接串和 `.local/` 内容不得提交。

## 本机体验

1. 在 `apps/api/.env` 将 `HY_DEMO_DATABASE` 设为实际体验库名。设置不同的 `DEMO_STAFF_PASSWORD` 和 `DEMO_ADMIN_PASSWORD`，各至少 12 个字符。
2. 在仓库根目录执行 `pnpm --filter @hongyan/api db:seed`，再[启动开发服务](../README.md#本地运行)。已有体验账号时，追加 `--existing-accounts` 仅补齐缺失场景，保留原凭证、活动日期和办理进度。
3. 前台可用学生 `0000000001`、负责人 `0000000002`，手动首次登录用学号后六位并改密。后台 `demo.teacher` 和 `demo.admin` 分别使用上述两个密码。

**多角色演示**　将相同的两个密码变量写入 `.local/demo.env`，运行 `pnpm demo:open`，打开 <http://127.0.0.1:5180>。选择身份会打开隔离窗口并自动处理首次改密。自行改密后请直接登录对应站点。[浏览器选择](acceptance.md#自动回归)

**macOS**　完成首次配置后可双击[一键启动.command](../一键启动.command)。启动器复用本仓库就绪服务，启动 API 前会重新生成客户端并应用待执行迁移。使用 `.local/pgdata` 时按连接串的回环地址和端口启动 PostgreSQL。日志在 `.local/start-logs/`。

## 首位技术管理员

仅限已构建的空账号库。用密码管理器生成 24–128 个可见 ASCII 字符的随机临时凭证，须含英文字母和数字。命令从标准输入读取。下例在 Bash 或 Zsh 中使用仓库外的受保护单行文件，用后安全移除。

```sh
pnpm db:init-admin trial.root 测试管理员 < /path/to/private-input
```

命令在事务中创建长期技术管理员并写入审计。首次登录后台须改密。已有账号时从后台[办理授权与凭证](../DESIGN.md#账号与活动团队)。

## 独立试用

1. **建库**　每轮新建专库。库名以 `hy_trial_` 开头，后缀仅含小写字母、数字或下划线。以 `hy_trial_r01` 为例，建库后由库所有者执行下列 SQL。

   ```sql
   COMMENT ON DATABASE hy_trial_r01 IS 'hongyan:trial';
   ```

2. **初始化**　将连接指向该库，确认当前模式为 `public`。按[本地运行](../README.md#本地运行)迁移并构建，随后[初始化首位技术管理员](#首位技术管理员)。管理员登录名须避开下表账号。
3. **可选装载**　仅当库中只有初始管理员且尚无活动时，执行 `pnpm trial:load hy_trial_r01`。下表账号均待发放，由技术管理员逐人签发临时凭证。试用仅使用模拟材料，一人一号。

   | 账号 | 可演练的任务 |
   | --- | --- |
   | `9900000001` | 学生，多岗报名、查看巡查时长 |
   | `9900000002` | 读书角与巡查负责人，查看回执、核对时长差异 |
   | `9900000003` | 开放日负责人，待活动获批后处理报名 |
   | `9900000004` | 读书角协作者、已录取学生，确认读书角通知，作为巡查漏列样本 |
   | `trial.teacher`、`trial.dual` | 独立审核员、兼任负责人的审核员 |

4. **启动**　执行 `pnpm trial:start hy_trial_r01`。前台 <https://127.0.0.1:4173> 与后台 <https://127.0.0.1:4174> 使用自签证书，转发至 `127.0.0.1:3100`。核对页面测试标识和导出文件的「【测试】」前缀。不同身份用独立浏览器配置文件，端口不隔离 Cookie。[跨角色验收](acceptance.md#跨角色验收)

### 重置试用库

**重置会清空本轮所有平台数据，包括管理员、审计、会话、作业、附件和导出文件。** 先保存证据、备份，停止服务并断开其他数据库连接。

仅对已装载的本轮专库执行 `pnpm trial:reset hy_trial_r01`。命令核对实际库名、标记、模式和装载记录，保留迁移并复位活动编号序列。重开须重新初始化、装载和签发凭证。

## 本机地址

在各启动终端导出相同的覆盖值。一键启动可在 `.local/env.sh` 中设置。[默认地址与端口](../apps/api/src/local.ts)

- `PORT`、`HY_WEB_PORT`、`HY_ADMIN_PORT`、`DEMO_LAUNCHER_PORT` 分别指定 API、前台、后台和身份选择页端口。
- `HY_LOCAL_HOST` 只接受 `localhost`、`127.0.0.1` 或 `::1`。开发时手动检查 Safari，给两个前端设置 `HY_LOCAL_HTTPS=1`。独立试用始终使用 HTTPS。

## 部署

- 发布 `apps/web/dist` 和 `apps/admin/dist`。两站均支持深链接刷新，把同源 `/api/v1` 转给同一 API，支持文件上传和事件流。
- API 入口为 `apps/api/dist/main.js`。保留整个 API 构建目录（含 Prisma 客户端和 `jobs/workbook-thread.js`）、工作区依赖及已生成的 `packages/contracts`。契约、模板或模型变更后重新生成并构建。

## 升级与回退

停写并停止后台任务。使用 PostgreSQL 18 的 `pg_dump -Fc` 备份，用 `pg_restore` 在独立库验证恢复。先在副本演练，再操作目标库。

已登记[数据库基线](../apps/api/prisma/migrations/000000000000_baseline/migration.sql)的库执行 `pnpm db:migrate`。核对业务记录和编号序列后，同版更新 API 和两个前端。升级前确认是否涉及下列两项变更。

- [报名次数限制](../apps/api/prisma/migrations/202612010001_registration_reapplication_limit/migration.sql)按版本回填成功重报次数，恢复机会由申请历史判定。回退旧应用时保留字段与历史，新版恢复前关闭报名写入。
- [统一异常登记](../apps/api/prisma/migrations/202612020001_unify_incidents/migration.sql)会删除旧出勤表及现场记录。正式异常的编号、核实结果、申诉和时长关联保留。

核验失败时保持停写，确认数据库与旧版兼容后再切回。需恢复备份时，先在独立库恢复并核对备份后的增量、回执和台账，再恢复服务。

### 旧迁移链切换

仅限使用旧迁移链、尚未登记基线的已有库。完成上述停写、备份与恢复验证后，一次性执行以下步骤。

1. 在过渡版本 `91e87dd` 运行 `pnpm db:migrate`，确认 38 项迁移成功，核对业务记录和编号序列。按报告处理非空退役字段或找不到学生的时长预览。
2. 旧预览无法可靠区分「省略学院列」与「学院列留空」。将已就绪的学生名单排入重验队列。

   ```sql
   UPDATE student_import_batch
   SET status = 'validating', version = version + 1, updated_at = CURRENT_TIMESTAMP
   WHERE status = 'ready';
   ```

3. 切回含基线的版本，确认业务结构与空库基线等价，再运行 `pnpm --filter @hongyan/api exec prisma migrate resolve --applied 000000000000_baseline`，保留原迁移记录。
4. 按[升级与回退](#升级与回退)应用增量迁移。新版 API 从原文件重建预览，审核员刷新后再确认。
