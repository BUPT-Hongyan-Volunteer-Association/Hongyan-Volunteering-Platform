# 三端记录页面示例

三张图均来自独立测试库的合成账号，截图尺寸为 1440 × 900。对应的布局和共享组件见[三端界面规范](../../DESIGN.md#桌面布局与共享记录组件)。

## 学生通知

「校园读书角整理」的地点修订获批后，已录取学生从「通知」查看新旧地点、版本和发布时间。打开详情标记已读，点击「确认收到」写入回执，负责人可在「通知与回执」核对确认时间和待跟进名单。[学生收件箱](../../apps/web/src/notices/MyNotices.vue) · [负责人回执](../../apps/web/src/notices/ActivityNotices.vue)

![学生收件箱中的活动地点变更通知](notice-summary.png)

## 异常登记

负责人从「我的管理活动 → 异常登记」查看最近记录，点击「登记异常」选择人员、日期和类型，填写经过。每人单独附材料。提交后可在后台「异常审核」查看，学生在自己的活动记录中看到待审核摘要。[异常登记页面](../../apps/web/src/activities/ActivityIncidents.vue)

![负责人在本次活动查看已提交的异常登记和审核状态](incident-register.png)

## 审核申诉

审核员从「申诉与更正」选中漏记反馈，核对已批准的修复结果并结案。左栏保留反馈队列，右栏显示结案说明，并可查看已批准的修复组和相关记录。窄屏从详情返回队列。[申诉组件](../../packages/ui/src/HourAppeals.vue) · [四账号时长回归](../../apps/api/test/hour-ledger-pages.mjs)

![审核员核对漏记反馈及结案结果](appeal-workspace.png)

## 更新截图

按[本地运行说明](../../README.md#本地运行)准备环境。将 `UI_CAPTURE_DIR` 设为已有目录的绝对路径，运行 `pnpm test:pages`。核对页面、状态和尺寸后，按本页三个原文件名替换。时长流程可另设 `HOUR_EVIDENCE_DIR` 导出合成工作簿、错误报告和截图。[页面回归入口](../../apps/api/test/pages.test.mjs)
