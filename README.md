# 鸿雁志愿服务平台

学生在「我的参与」按活动查看报名结果、通知和时长。负责人在同一前台管理招募、现场登记和时长核对。审核员和技术管理员从后台办理审批、账号授权与团队交接。

[界面示例](DESIGN.md#界面示例) · [运行与维护](docs/operations.md) · [导入模板](packages/contracts/templates/) · [接口契约](packages/contracts/openapi.yaml)

## 本地运行

准备 [Node.js 24](.nvmrc)、[pnpm 10.32.1](package.json) 和 PostgreSQL 18.7。新建空库，将[环境示例](apps/api/.env.example) 复制为 `apps/api/.env`，填入 `DATABASE_URL`。已有数据请先看[数据库基线](#数据库基线)。

在仓库根目录执行以下命令。Windows PowerShell 可用 `pnpm.cmd`。

```sh
pnpm install --frozen-lockfile
pnpm contracts:generate
pnpm db:generate
pnpm db:migrate
pnpm build
```

迁移不会创建账号。首次登录前，选择[装载体验数据](docs/operations.md#本机体验)或[初始化首位技术管理员](docs/operations.md#首位技术管理员)。开发时分别在三个终端运行以下命令。

| 服务 | 启动命令 | 默认地址 |
| --- | --- | --- |
| API | `pnpm dev:api` | `http://127.0.0.1:3000` |
| 前台 | `pnpm dev:web` | <http://localhost:5173> |
| 后台 | `pnpm dev:admin` | <http://localhost:5174> |

## 独立试用

每轮用专库和模拟业务数据，为每位测试者分配独立账号。按[试用指南](docs/operations.md#独立试用)启动本机 HTTPS 预览。

## 开发检查

提交前运行 `pnpm typecheck` 和 `pnpm build`。按改动范围查阅[回归与验收](docs/acceptance.md)、[工程协作约定](AGENTS.md)和[界面规范](DESIGN.md)。

## 数据库基线

已有库先确认迁移历史并验证备份。旧迁移链需[单独切换到基线](docs/operations.md#旧迁移链切换)，再按[升级与回退](docs/operations.md#升级与回退)更新服务。
