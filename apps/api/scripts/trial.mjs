import { audit } from '../dist/audit.js';
import { Database } from '../dist/database.js';

const [command, name] = process.argv.slice(2);
if (process.argv.length !== 4 || !['start', 'load', 'reset'].includes(command) || !/^hy_trial_[a-z0-9_]+$/.test(name))
  throw Error('请明确指定本轮独立测试库 hy_trial_<轮次>');

async function load(tx) {
  const admin = await tx.auditEvent.findFirst({ where: { action: 'initialize_tech_admin' } });
  if (!admin || await tx.account.count() !== 1 || await tx.activity.count())
    throw Error('请在只完成首位技术管理员初始化的测试库装载，已有进度不会覆盖');
  const { seedScenarios } = await import('./seed.mjs');
  await seedScenarios(tx, { trial: true });
  await audit(tx, { actor_id: admin.actor_id, action: 'load_trial', resource_type: 'account',
    resource_id: admin.actor_id, reason: '装载独立测试场景', after: { database: name } });
}

async function reset(tx) {
  const loaded = await tx.auditEvent.findFirst({ where: { action: 'load_trial' } });
  if (loaded?.after?.database !== name) throw Error('未找到本轮装载记录，拒绝重置');
  const connected = await tx.$queryRaw`
    SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
      AND pid <> pg_backend_pid() AND backend_type = 'client backend' LIMIT 1`;
  if (connected.length) throw Error('请先停止本轮服务并断开其他数据库连接');
  // 只清空平台表，不级联到其他表，保留迁移历史。
  await tx.$executeRaw`TRUNCATE account, role_grant, student, student_import_batch, student_import_row,
    login_window, http_session, audit_event, command_receipt, export_job, activity, activity_change_event,
    activity_group_image, activity_member, activity_review, activity_revision, registration, registration_history,
    questionnaire_answer, questionnaire_response, exit_request, notice, notice_receipt, notification_event,
    evidence_file, incident, hour_appeal, hour_correction_group, hour_correction_group_activity, hour_fact_review,
    hour_import_batch, hour_import_file, hour_import_row, hour_ledger_lock, hour_record`;
  await tx.$executeRaw`ALTER SEQUENCE activity_code_seq RESTART`;
}

const db = new Database();
try {
  await db.$transaction(async tx => {
    const [target] = await tx.$queryRaw`
      SELECT 1 FROM pg_database WHERE datname = current_database() AND datname::text = ${name}
        AND shobj_description(oid, 'pg_database') = 'hongyan:trial' AND current_schema() = 'public'`;
    if (!target) throw Error('实际连接的库名、标记或模式不符合指定测试库');
    if (command === 'start') return;
    await tx.$executeRaw`LOCK TABLE account IN SHARE ROW EXCLUSIVE MODE`;
    if (command === 'load') await load(tx);
    else await reset(tx);
  }, { timeout: 30000 });
} finally {
  await db.$disconnect();
}

if (command === 'start') {
  process.env.HY_TRIAL = '1';
  const { createApp } = await import('../dist/app.js');
  const { previewSite } = await import('../../../config/vite.shared.ts');
  const api = await createApp();
  api.enableShutdownHooks();
  await api.listen(Number(process.env.PORT ?? 3100), '127.0.0.1');
  const target = await api.getUrl();
  const web = await previewSite('web', target, Number(process.env.HY_WEB_PORT ?? 4173));
  const admin = await previewSite('admin', target, Number(process.env.HY_ADMIN_PORT ?? 4174));
  console.log('独立测试库', name);
  web.printUrls();
  admin.printUrls();
} else console.log(command === 'load' ? '测试场景已装载，请逐人签发临时凭证' : '测试库已清空，请重新初始化首位技术管理员');
