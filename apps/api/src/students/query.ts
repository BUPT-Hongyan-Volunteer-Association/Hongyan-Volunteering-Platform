import type { StudentPage } from '@hongyan/contracts/types';
import { excludedAccountRoles, managedAccountScope } from '../auth/account-access.js';
import type { Actor } from '../auth/session.guard.js';
import type { Database } from '../database.js';
import { pagination } from '../activities/read.js';
import { invalid, invisible } from '../http.js';
import { studentView, type StudentProfileRow } from './student-profile.js';
import type { Prisma } from '../generated/prisma/client.js';

export async function getStudentByNumber(db: Database, student_no: string, actor: Actor) {
  if (!/^\d{10}$/.test(student_no)) invalid('student_no', '学号须为十位数字');
  const [row] = await db.$queryRaw<StudentProfileRow[]>`
    SELECT s.id, s.student_no, s.version, s.grade, s.class_name, s.college,
           s.created_at, s.updated_at, s.account_id,
           jsonb_build_object('display_name', a.display_name, 'active', a.active) AS account
    FROM student s JOIN account a ON a.id = s.account_id
    WHERE s.student_no = ${student_no}::char(10)
      AND NOT EXISTS (
        SELECT 1 FROM role_grant g WHERE g.account_id = a.id
          AND g.role = ANY(${excludedAccountRoles(actor)}::"Role"[])
      )`;
  if (!row) invisible();
  return studentView(row);
}

/** 学生档案页面与导出共用的搜索、年级和账号状态条件。 */
export function studentWhere(filters: {
  q?: string;
  grade?: string;
  status?: 'active' | 'inactive';
  student_ids?: string[];
}): Prisma.StudentWhereInput {
  const q = filters.q?.trim();
  return {
    ...(filters.student_ids && { id: { in: filters.student_ids } }),
    ...(filters.grade && { grade: filters.grade }),
    ...(filters.status && { account: { active: filters.status === 'active' } }),
    ...(q && {
      OR: [
        { student_no: { contains: q } },
        { account: { display_name: { contains: q } } },
      ],
    }),
  };
}

export async function listStudents(db: Database, query: Record<string, string>, actor: Actor) {
  const { page, page_size, skip } = pagination(query);
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 100))
    invalid('q', '搜索词过长');
  if (Object.keys(query).some(key => !['q', 'grade', 'status', 'page', 'page_size', 'include_management'].includes(key)))
    invalid('query', '含有不支持的查询参数');
  if (query.include_management !== undefined && !['true', 'false'].includes(query.include_management))
    invalid('include_management', '账号办理查询选项无效');
  const status = query.status;
  if (status !== undefined && status !== 'active' && status !== 'inactive')
    invalid('status', '账号状态筛选值无效');
  if (query.grade !== undefined && !/^\d{4}$/.test(query.grade.trim()))
    invalid('grade', '年级筛选值无效');
  const q = query.q?.trim();
  const grade = query.grade?.trim();
  const where = studentWhere({ q, grade, status });
  return db.$transaction(
    async (tx) => {
      const total = await tx.student.count({ where });
      const [options] = await tx.$queryRaw<Pick<StudentPage, 'grade_options'>[]>`
        SELECT COALESCE(array_agg(DISTINCT grade ORDER BY grade DESC) FILTER (WHERE grade <> ''), '{}') AS grade_options
        FROM student
      `;
      const items =
        skip < total
          ? await tx.student.findMany({
              where,
              include: { account: { select: { display_name: true, active: true } } },
              orderBy: { student_no: 'asc' },
              skip,
              take: page_size,
            })
          : [];
      let manageable: Set<string> | undefined;
      if (query.include_management === 'true' && items.length) {
        const accounts = await tx.account.findMany({
          where: { ...managedAccountScope(actor), id: { in: items.map(row => row.account_id) } },
          select: { id: true },
        });
        manageable = new Set(accounts.map(row => row.id));
      }
      return {
        items: items.map(row => ({ ...studentView(row), ...(manageable && { can_manage: manageable.has(row.account_id) }) })),
        page,
        page_size,
        total,
        ...options,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
