# 工程协作约定

修改前先找同类实现，优先复用。只为具体失败场景增加兜底，避免重复校验和无用途的防御分支。

## 修改位置

- 学生与负责人页面放在 `apps/web`，后台放在 `apps/admin`。专用组件就近放，共用组件与样式归 `packages/ui`。遵循[界面规范](DESIGN.md)，导航随[前台路由](apps/web/src/router.ts)和[后台配置](apps/admin/src/navigation.ts)维护。
- 服务端按业务放在 `apps/api/src`。活动读取与时段校验复用 `activities/read.ts`、`activities/schedule.ts`。工作簿解析、批次预览与错误报告归 `hours`。两端共用[北京时间函数](packages/contracts/src/calendar.ts)和[报名规则](packages/contracts/src/activity.ts)。
- 接口先改 [OpenAPI](packages/contracts/openapi.yaml)，执行 `pnpm contracts:generate` 再更新调用方。复用生成的类型、约束、校区、模板和资源元数据，生成目录不提交。页面经共享请求层访问同源 `/api/v1`。

## 数据与权限

- 业务字段用 `snake_case`，学号、十进制时长用字符串。数据库会话用 UTC，接口时刻带时区，服务日期和筛选按北京时间。只新增迁移，保留已应用的 SQL，同时核对 Prisma 模型、条件索引、约束、触发器和序列。[旧库切换](docs/operations.md#旧迁移链切换)
- 在同一快照核验会话、账号和角色，逐请求判断活动范围。列表先限定权限和筛选，再在同一快照计数、取页。合并读取时仍须隔离每人的报名、答卷和入群信息。
- 写请求校验 CSRF，复用 [Workflow](apps/api/src/workflow.ts) 在事务内获锁、复核原会话与权限、处理幂等回放。决定、历史、事件和脱敏审计一起提交。结果未知沿用原幂等键，写入成功后刷新失败只重读，版本冲突先复核。
- 首次和自助改密共用 `/auth/change-password`。改密、重置或签发凭证时在事务内递增账号版本并撤销旧会话。自助改密后使用新 Cookie 和 CSRF 令牌。
- 授权校验 `roles_version`，成员变更校验 `team_version`。复用 [validRoleAt 和 eligibleOrganizer](apps/api/src/auth/account-access.ts) 判断有效期与接任资格。保留唯一主负责人和至少一位可登录的长期技术管理员。

## 业务边界

- 公开端只读获批版本，修订驳回或撤回后回到获批版。按服务器接收时间判断共用报名窗口，按项核验录取、候补和有效报名容量。录取前在锁内复核版本、学生、获批安排及余量。
- 「我的参与」按本人可见活动分页后汇总报名项、有效台账、通知和反馈。个人日程只看已录取活动。活动审核与时长批次列表读摘要，详情再读冻结内容、差异或完整警告。
- [时长差异清单](apps/api/src/hours/reconciliation.ts)只读，不能据此记缺席、入账或改变审批。三端查账和明细导出共用 [readHourLedger](apps/api/src/hours/read-ledger.ts)。仅批准的批次或修复组可入账，旧记录保留原 ID 和数值。
- [导出](apps/api/src/exports)保存发起人、类型和筛选范围。后台认领作业生成单个 XLSX，仅发起人可查询和下载，每次按原范围复核当前权限。凭证、令牌和敏感附件不得写入[审计](apps/api/src/audit.ts)或日志。

## 验证与清理

优先运行[已有回归](docs/acceptance.md)。仅在明确要求或现有用例未覆盖具体验收条件、回归风险时补测。权限和并发用真实 API 与独立测试库验证，界面从对应角色的正常入口走查。

[试用](docs/operations.md#独立试用)使用专库和合成材料。升级数据库客户端时复核 `trial:reset` 的 Prisma 表映射、非平台表隔离及事务回退。只清理本轮临时产物，逐项核对 `.local/` 下的开发库、工具链和凭证。
