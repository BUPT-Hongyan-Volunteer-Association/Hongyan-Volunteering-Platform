import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../dist/auth/password.js';

// The core seed supplies the owner, reviewers and two real activities. Fill only the gap.
export async function students(db, total) {
  const count = total - await db.student.count();
  const password = randomUUID();
  const hash = await hashPassword(password);
  const accounts = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(), username: String(8200000000 + i), display_name: '验收学生' + i,
    must_change_password: false, password_hash: hash,
  }));
  const people = accounts.map(a => ({
    id: randomUUID(), student_no: a.username, account_id: a.id,
  }));
  await db.account.createMany({ data: accounts });
  await db.student.createMany({ data: people });
  await db.roleGrant.createMany({ data: accounts.map(a => ({ account_id: a.id, role: 'student' })) });
  return { people, password };
}

export async function activities(db, total, hotCount, historicalCount, people) {
  const base = await db.activityRevision.findFirstOrThrow({
    where: { activity: { activity_code: 'P2026-0001' }, revision: 1 },
  });
  const count = total - await db.activity.count();
  const rows = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(), activity_code: 'T-' + String(i + 1).padStart(5, '0'),
    status: 'published', working_revision: 1, published_revision: 1,
  }));
  const date = days => new Date(Date.now() + days * 86400000).toISOString();
  const content = { ...base.content, registration_opens_at: date(-2), registration_closes_at: date(2),
    schedule: { schedule_type: 'continuous', starts_at: date(3), ends_at: date(4) },
    capacity: 5000, waitlist_capacity: 0, registration_mode: 'whole', questions: [],
  };
  await db.activity.createMany({ data: rows });
  await db.activityRevision.createMany({ data: rows.map(a => ({ activity_id: a.id, revision: 1,
    revision_state: 'approved', content: { ...content, title: '验收活动' + a.activity_code },
    created_by: base.created_by, approved_at: new Date(),
  })) });
  await db.activityMember.createMany({ data: rows.map(a => ({
    activity_id: a.id, account_id: base.created_by, member_role: 'owner',
  })) });
  const background = rows.slice(hotCount).map(a => a.id);
  const studentIds = people.map(s => s.id);
  const needed = historicalCount - await db.registration.count();
  if (needed > 0) {
    // Distribute across students and activities; reserve fresh relations for every timed write.
    await db.$executeRaw`
      WITH dataset AS (SELECT ${studentIds}::uuid[] AS students, ${background}::uuid[] AS activities)
      INSERT INTO registration (id, student_id, activity_id, status)
      SELECT gen_random_uuid(), students[1 + n % cardinality(students)],
        activities[1 + ((n % cardinality(students)) + n / cardinality(students)) % cardinality(activities)],
        'submitted'
      FROM dataset, generate_series(0, ${needed}::int - 1) n`;
    await db.$executeRaw`
      INSERT INTO registration_history (registration_id, version, status, submitted_at, changed_at, actor_id)
      SELECT r.id, r.version, r.status, r.submitted_at, r.submitted_at, s.account_id
      FROM registration r JOIN student s ON s.id = r.student_id
      WHERE r.activity_id = ANY(${background}::uuid[])`;
  }
  for (const table of ['activity', 'activity_revision', 'activity_member', 'registration', 'registration_history', 'student'])
    await db.$executeRawUnsafe('ANALYZE ' + table);
  return rows;
}
