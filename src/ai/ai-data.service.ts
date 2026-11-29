import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ClassLevel, Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { CREDIT_MARK, PASS_MARK, round1, subjectByCode, subjectName, termName } from '../common/results';
import { isOversight } from '../common/scope';
import { LGA_NAMES } from '../common/lgas';
import { PrismaService } from '../prisma/prisma.service';
import { PUPILS_PER_SUBJECT_TEACHER } from '../staff/staff-attendance.controller';

export type GroupBy = 'subject' | 'lga' | 'school' | 'sex' | 'level';
const GROUP_SQL: Record<GroupBy, Prisma.Sql> = {
  subject: Prisma.sql`cs."subjectCode"`,
  lga: Prisma.sql`sc.lga`,
  school: Prisma.sql`sc.name || ' (' || sc.lga || ')'`,
  sex: Prisma.sql`st.sex::text`,
  level: Prisma.sql`ca.level::text`,
};

const n = (x: bigint | number | null) => Number(x ?? 0);
const pct = (part: number, whole: number) => (whole ? round1((part / whole) * 100) : null);

/**
 * Figures the AI features read. Every query returns totals only (no student names or IDs) and keeps an LGA officer
 * or LGA inspector to their own LGA.
 */
@Injectable()
export class AiDataService {
  constructor(private readonly prisma: PrismaService) {}

  /** The LGA a query must stay in, checking any LGA the caller asked for. */
  area(actor: AuthUser, lga?: string | null) {
    if (!isOversight(actor)) throw new ForbiddenException('You do not have access to this.');
    if (lga && !LGA_NAMES.includes(lga)) throw new BadRequestException(`${lga} is not an Osun LGA.`);
    if (actor.lga) return actor.lga;
    return lga || null;
  }

  /** Sessions (newest first) and their terms, so questions like "last term" can be resolved. */
  async calendar() {
    const sessions = await this.prisma.academicSession.findMany({ include: { terms: { orderBy: { number: 'asc' } } }, orderBy: { startDate: 'desc' }, take: 6 });
    return sessions.map((s) => ({
      id: s.id, name: s.name, isCurrent: s.isCurrent,
      terms: s.terms.map((t) => ({ id: t.id, number: t.number, name: termName(t.number), isCurrent: t.isCurrent, startDate: t.startDate.toISOString().slice(0, 10), endDate: t.endDate.toISOString().slice(0, 10) })),
    }));
  }

  /** Resolves a session name (e.g. "2025/2026") to an id; the current session when none is given. */
  async sessionId(name?: string | null) {
    const s = name
      ? await this.prisma.academicSession.findFirst({ where: { name } })
      : await this.prisma.academicSession.findFirst({ where: { isCurrent: true } });
    if (!s) throw new BadRequestException(name ? `No session called ${name}.` : 'No current session is set.');
    return s.id;
  }

  /**
   * Released results grouped by subject, LGA, school, sex or class level: entries, average, pass and credit rates.
   * Only results a school has released count, as on the dashboards.
   */
  async subjectPerformance(actor: AuthUser, q: { session?: string | null; term?: number | null; lga?: string | null; subject?: string | null; level?: string | null; groupBy?: GroupBy }) {
    const lga = this.area(actor, q.lga);
    const sessionId = await this.sessionId(q.session);
    const groupBy: GroupBy = q.groupBy && GROUP_SQL[q.groupBy] ? q.groupBy : 'subject';
    if (q.subject && !subjectByCode.has(q.subject)) throw new BadRequestException(`Unknown subject code ${q.subject}.`);
    if (q.level && !(Object.values(ClassLevel) as string[]).includes(q.level)) throw new BadRequestException(`Unknown class level ${q.level}.`);
    const where = [
      Prisma.sql`sh.status = 'APPROVED'`,
      Prisma.sql`s.total IS NOT NULL`,
      Prisma.sql`t."sessionId" = ${sessionId}::uuid`,
      ...(q.term ? [Prisma.sql`t.number = ${q.term}`] : []),
      ...(lga ? [Prisma.sql`sc.lga = ${lga}`] : []),
      ...(q.subject ? [Prisma.sql`cs."subjectCode" = ${q.subject}`] : []),
      ...(q.level ? [Prisma.sql`ca.level = ${q.level}::"ClassLevel"`] : []),
    ];
    const key = GROUP_SQL[groupBy];
    const rows = await this.prisma.$queryRaw<{ key: string; entries: bigint; average: number; passes: bigint; credits: bigint; schools: bigint }[]>`
      SELECT ${key} AS key, count(*) AS entries, avg(s.total)::float AS average,
        count(*) FILTER (WHERE s.total >= ${PASS_MARK}) AS passes, count(*) FILTER (WHERE s.total >= ${CREDIT_MARK}) AS credits,
        count(DISTINCT sc.id) AS schools
      FROM "Score" s
      JOIN "ScoreSheet" sh ON sh.id = s."sheetId"
      JOIN "Term" t ON t.id = sh."termId"
      JOIN "ClassSubject" cs ON cs.id = sh."classSubjectId"
      JOIN "ClassArm" ca ON ca.id = cs."classArmId"
      JOIN "School" sc ON sc.id = ca."schoolId"
      JOIN "Student" st ON st.id = s."studentId"
      JOIN "ClassResult" cr ON cr."classArmId" = ca.id AND cr."termId" = sh."termId"
      WHERE ${Prisma.join(where, ' AND ')}
      GROUP BY 1 ORDER BY 2 DESC LIMIT 60`;
    return {
      scope: lga ? `${lga} LGA` : 'Osun State',
      groupBy,
      filters: { session: q.session ?? 'current', term: q.term ? termName(q.term) : 'all terms', subject: q.subject ? subjectName(q.subject) : 'all subjects', level: q.level ?? 'all levels' },
      rows: rows.map((r) => ({
        name: groupBy === 'subject' ? subjectName(r.key) : groupBy === 'sex' ? (r.key === 'F' ? 'Girls' : 'Boys') : r.key,
        entries: n(r.entries), schools: n(r.schools), average: round1(r.average), passRate: pct(n(r.passes), n(r.entries)), creditRate: pct(n(r.credits), n(r.entries)),
      })),
      passMark: PASS_MARK,
    };
  }

  /**
   * Teachers needed and available per school and subject in junior and senior secondary classes this session: one
   * subject teacher per 40 pupils taking the subject, against active teaching staff posted there who teach it.
   */
  async teacherSupply(lga: string | null, subject?: string | null) {
    const session = await this.prisma.academicSession.findFirst({ where: { isCurrent: true } });
    if (!session) return [];
    const demand = await this.prisma.$queryRaw<{ schoolId: string; code: string; pupils: bigint }[]>`
      SELECT s.id AS "schoolId", cs."subjectCode" AS code, count(cp.id) AS pupils
      FROM "ClassSubject" cs JOIN "ClassArm" ca ON ca.id = cs."classArmId" JOIN "School" s ON s.id = ca."schoolId"
      LEFT JOIN "ClassPlacement" cp ON cp."classArmId" = ca.id
      WHERE ca."sessionId" = ${session.id}::uuid AND s."isActive" AND ca.level::text NOT LIKE 'PRIMARY%'
        AND (${lga}::text IS NULL OR s.lga = ${lga}) AND (${subject ?? null}::text IS NULL OR cs."subjectCode" = ${subject ?? null})
      GROUP BY 1, 2`;
    const supply = await this.prisma.$queryRaw<{ schoolId: string; code: string; teachers: bigint }[]>`
      SELECT s.id AS "schoolId", x.code, count(*) AS teachers FROM "Staff" st
      JOIN "School" s ON s.id = st."currentSchoolId" CROSS JOIN LATERAL unnest(st.subjects) AS x(code)
      WHERE st.category = 'TEACHING' AND st.status = 'ACTIVE' AND s."isActive"
        AND (${lga}::text IS NULL OR s.lga = ${lga}) AND (${subject ?? null}::text IS NULL OR x.code = ${subject ?? null})
      GROUP BY 1, 2`;
    const key = (a: string, b: string) => `${a}|${b}`;
    const out = new Map<string, { schoolId: string; code: string; pupils: number; needed: number; teachers: number }>();
    for (const d of demand) {
      const pupils = n(d.pupils);
      out.set(key(d.schoolId, d.code), { schoolId: d.schoolId, code: d.code, pupils, needed: Math.ceil(pupils / PUPILS_PER_SUBJECT_TEACHER), teachers: 0 });
    }
    for (const s of supply) {
      const k = key(s.schoolId, s.code);
      const row = out.get(k) ?? { schoolId: s.schoolId, code: s.code, pupils: 0, needed: 0, teachers: 0 };
      row.teachers = n(s.teachers);
      out.set(k, row);
    }
    return [...out.values()];
  }

  /** Subject shortages added up by subject (and by LGA at state level), for questions to Ask EduOS. */
  async shortages(actor: AuthUser, q: { lga?: string | null; subject?: string | null }) {
    const lga = this.area(actor, q.lga);
    const rows = await this.teacherSupply(lga, q.subject);
    const bySubject = new Map<string, { pupils: number; needed: number; teachers: number; shortfall: number; surplus: number; schoolsShort: number }>();
    for (const r of rows) {
      const b = bySubject.get(r.code) ?? { pupils: 0, needed: 0, teachers: 0, shortfall: 0, surplus: 0, schoolsShort: 0 };
      b.pupils += r.pupils;
      b.needed += r.needed;
      b.teachers += r.teachers;
      const gap = r.needed - r.teachers;
      if (gap > 0) { b.shortfall += gap; b.schoolsShort++; } else b.surplus += -gap;
      bySubject.set(r.code, b);
    }
    return {
      scope: lga ? `${lga} LGA` : 'Osun State',
      rule: `One subject teacher for every ${PUPILS_PER_SUBJECT_TEACHER} pupils taking the subject, junior and senior secondary only.`,
      subjects: [...bySubject.entries()]
        .map(([code, b]) => ({ subject: subjectName(code), code, ...b }))
        .sort((a, b) => b.shortfall - a.shortfall || a.subject.localeCompare(b.subject))
        .slice(0, 40),
    };
  }
}
