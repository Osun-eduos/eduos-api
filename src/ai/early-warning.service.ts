import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ClassLevel, Prisma, Role } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { className } from '../common/classes';
import { addDays, today } from '../common/dates';
import { PASS_MARK, round1, termName } from '../common/results';
import { isOversight, schoolsInScope, seesLga } from '../common/scope';
import { currentTerm } from '../common/session';
import { PrismaService } from '../prisma/prisma.service';
import { EARLY_WARNING_MODEL, pupilRisk, PupilSignals, schoolOutlook } from './early-warning';

interface Pupil {
  studentId: string;
  schoolId: string;
  classId: string;
  level: ClassLevel;
  arm: string;
  surname: string;
  firstName: string;
  learnerId: string;
}

const n = (x: bigint | number | null) => Number(x ?? 0);
const pct = (a: number, b: number) => (b ? round1((a / b) * 100) : null);

/** Pupils at risk of failing or dropping out, and schools heading into difficulty. */
@Injectable()
export class EarlyWarningService {
  constructor(private readonly prisma: PrismaService) {}

  private async session() {
    const term = await currentTerm(this.prisma);
    const session = term?.session ?? (await this.prisma.academicSession.findFirst({ where: { isCurrent: true } }));
    if (!session) throw new BadRequestException('The Ministry has not set the current session yet.');
    return { term, session };
  }

  /** Pupils on roll this session in the given classes or schools. */
  private async pupils(sessionId: string, where: { schoolIds?: string[]; classIds?: string[] }): Promise<Pupil[]> {
    if (!where.schoolIds?.length && !where.classIds?.length) return [];
    return this.prisma.$queryRaw<Pupil[]>`
      SELECT cp."studentId", ca."schoolId", ca.id AS "classId", ca.level, ca.arm, st.surname, st."firstName", st."learnerId"
      FROM "ClassPlacement" cp JOIN "ClassArm" ca ON ca.id = cp."classArmId" JOIN "Student" st ON st.id = cp."studentId"
      WHERE cp."sessionId" = ${sessionId}::uuid AND st.status = 'ACTIVE' AND st."currentSchoolId" = ca."schoolId"
        AND ${where.classIds?.length ? Prisma.sql`ca.id IN (${Prisma.join(where.classIds.map((c) => Prisma.sql`${c}::uuid`))})` : Prisma.sql`ca."schoolId" IN (${Prisma.join(where.schoolIds!.map((s) => Prisma.sql`${s}::uuid`))})`}`;
  }

  /** Attendance and results signals for each pupil. */
  async signals(pupils: { studentId: string }[], term: { startDate: Date; endDate: Date } | null): Promise<Map<string, PupilSignals>> {
    const ids = pupils.map((p) => p.studentId);
    const out = new Map<string, PupilSignals>(ids.map((id) => [id, { attendanceRate: null, marks: 0, recentRate: null, absenceStreak: 0, latestAverage: null, previousAverage: null, failing: 0, subjects: 0 }]));
    if (!ids.length) return out;
    const idList = Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`));
    const from = term?.startDate ?? addDays(today(), -120);
    const to = term?.endDate ?? today();

    const att = await this.prisma.$queryRaw<{ studentId: string; marks: bigint; present: bigint }[]>`
      SELECT m."studentId", count(*) AS marks, count(*) FILTER (WHERE m.status IN ('PRESENT', 'LATE', 'EXCUSED')) AS present
      FROM "AttendanceMark" m JOIN "AttendanceRegister" r ON r.id = m."registerId"
      WHERE m."studentId" IN (${idList}) AND r.date BETWEEN ${from} AND ${to}
      GROUP BY 1`;
    for (const a of att) {
      const s = out.get(a.studentId)!;
      s.marks = n(a.marks);
      s.attendanceRate = pct(n(a.present), n(a.marks));
    }
    const recent = await this.prisma.$queryRaw<{ studentId: string; statuses: string[] }[]>`
      SELECT "studentId", array_agg(status ORDER BY date DESC) AS statuses FROM (
        SELECT m."studentId", m.status::text AS status, r.date, row_number() OVER (PARTITION BY m."studentId" ORDER BY r.date DESC) AS rn
        FROM "AttendanceMark" m JOIN "AttendanceRegister" r ON r.id = m."registerId"
        WHERE m."studentId" IN (${idList}) AND r.date <= ${to}
      ) x WHERE rn <= 15 GROUP BY 1`;
    for (const r of recent) {
      const s = out.get(r.studentId)!;
      if (r.statuses.length >= 5) s.recentRate = pct(r.statuses.filter((x) => x !== 'ABSENT').length, r.statuses.length);
      let streak = 0;
      for (const x of r.statuses) {
        if (x !== 'ABSENT') break;
        streak++;
      }
      s.absenceStreak = streak;
    }
    const scores = await this.prisma.$queryRaw<{ studentId: string; termStart: Date; average: number; subjects: bigint; failing: bigint }[]>`
      SELECT s."studentId", t."startDate" AS "termStart", avg(s.total)::float AS average, count(*) AS subjects, count(*) FILTER (WHERE s.total < ${PASS_MARK}) AS failing
      FROM "Score" s JOIN "ScoreSheet" sh ON sh.id = s."sheetId" JOIN "Term" t ON t.id = sh."termId"
      WHERE s."studentId" IN (${idList}) AND sh.status = 'APPROVED' AND s.total IS NOT NULL AND t."startDate" <= ${to}
      GROUP BY 1, 2 ORDER BY 2 DESC`;
    const seen = new Map<string, number>();
    for (const r of scores) {
      const k = seen.get(r.studentId) ?? 0;
      const s = out.get(r.studentId)!;
      if (k === 0) {
        s.latestAverage = round1(r.average);
        s.subjects = n(r.subjects);
        s.failing = n(r.failing);
      } else if (k === 1) s.previousAverage = round1(r.average);
      seen.set(r.studentId, k + 1);
    }
    return out;
  }

  /** At-risk pupils for a school administrator, a class teacher (their classes), or an oversight user drilling into one school. */
  async pupilsAtRisk(actor: AuthUser, q: { schoolId?: string; classId?: string; all?: boolean }) {
    const { term, session } = await this.session();
    let where: { schoolIds?: string[]; classIds?: string[] };
    let school: { id: string; name: string; lga: string } | null = null;
    if (actor.role === Role.SCHOOL_ADMIN) {
      where = q.classId ? { classIds: [q.classId] } : { schoolIds: [actor.schoolId!] };
      school = await this.prisma.school.findUnique({ where: { id: actor.schoolId! }, select: { id: true, name: true, lga: true } });
    } else if (actor.role === Role.TEACHER) {
      const mine = await this.prisma.classArm.findMany({ where: { classTeacherId: actor.id, sessionId: session.id }, select: { id: true } });
      if (!mine.length) return { model: EARLY_WARNING_MODEL, term: term ? termName(term.number) : null, session: session.name, school: null, classes: [], pupils: [], counts: { HIGH: 0, MEDIUM: 0, checked: 0 } };
      const ids = mine.map((m) => m.id);
      if (q.classId && !ids.includes(q.classId)) throw new NotFoundException('Class not found.');
      where = { classIds: q.classId ? [q.classId] : ids };
    } else if (isOversight(actor)) {
      if (!q.schoolId) throw new BadRequestException('Choose a school.');
      school = await this.prisma.school.findUnique({ where: { id: q.schoolId }, select: { id: true, name: true, lga: true } });
      if (!school || !seesLga(actor, school.lga)) throw new NotFoundException('School not found.');
      where = q.classId ? { classIds: [q.classId] } : { schoolIds: [school.id] };
    } else {
      throw new ForbiddenException('You do not have access to this.');
    }
    let pupils = await this.pupils(session.id, where);
    if (actor.role === Role.SCHOOL_ADMIN) pupils = pupils.filter((p) => p.schoolId === actor.schoolId);
    if (school) pupils = pupils.filter((p) => p.schoolId === school!.id);
    const sig = await this.signals(pupils, term);
    const rows = pupils
      .map((p) => {
        const s = sig.get(p.studentId)!;
        const r = pupilRisk(s);
        return { studentId: p.studentId, name: `${p.surname} ${p.firstName}`, learnerId: p.learnerId, classId: p.classId, className: className(p.level, p.arm), risk: r.score, level: r.level, reasons: r.reasons, insufficient: r.insufficient, signals: s };
      })
      .filter((x) => q.all || x.level !== 'LOW')
      .sort((a, b) => b.risk - a.risk || a.name.localeCompare(b.name));
    const classes = [...new Map(pupils.map((p) => [p.classId, { id: p.classId, name: className(p.level, p.arm) }])).values()].sort((a, b) => a.name.localeCompare(b.name));
    return {
      model: EARLY_WARNING_MODEL,
      term: term ? termName(term.number) : null,
      session: session.name,
      school,
      classes,
      pupils: rows.slice(0, 300),
      counts: { HIGH: rows.filter((x) => x.level === 'HIGH').length, MEDIUM: rows.filter((x) => x.level === 'MEDIUM').length, checked: pupils.length },
    };
  }

  /** Schools heading into difficulty, for the Ministry, LGA officers and inspectors. */
  async schools(actor: AuthUser, q: { lga?: string }) {
    if (!isOversight(actor)) throw new ForbiddenException('You do not have access to this.');
    const { term, session } = await this.session();
    const lga = actor.lga ?? q.lga ?? null;
    const schools = await this.prisma.school.findMany({ where: { isActive: true, ...schoolsInScope(actor), ...(lga ? { lga } : {}) }, select: { id: true, name: true, code: true, lga: true } });
    if (!schools.length) return { model: EARLY_WARNING_MODEL, session: session.name, term: term ? termName(term.number) : null, schools: [], counts: { HIGH: 0, MEDIUM: 0, checked: 0 } };
    const ids = Prisma.join(schools.map((s) => Prisma.sql`${s.id}::uuid`));

    // Pass rate in released results over the last four terms with results.
    const terms = await this.prisma.term.findMany({ where: { startDate: { lte: today() } }, orderBy: { startDate: 'desc' }, take: 4, select: { id: true, startDate: true } });
    const passes = terms.length
      ? await this.prisma.$queryRaw<{ schoolId: string; termStart: Date; entries: bigint; passes: bigint }[]>`
          SELECT ca."schoolId", t."startDate" AS "termStart", count(*) AS entries, count(*) FILTER (WHERE s.total >= ${PASS_MARK}) AS passes
          FROM "Score" s JOIN "ScoreSheet" sh ON sh.id = s."sheetId" JOIN "Term" t ON t.id = sh."termId"
          JOIN "ClassSubject" cs ON cs.id = sh."classSubjectId" JOIN "ClassArm" ca ON ca.id = cs."classArmId"
          JOIN "ClassResult" cr ON cr."classArmId" = ca.id AND cr."termId" = sh."termId"
          WHERE ca."schoolId" IN (${ids}) AND sh.status = 'APPROVED' AND s.total IS NOT NULL AND t.id IN (${Prisma.join(terms.map((t) => Prisma.sql`${t.id}::uuid`))})
          GROUP BY 1, 2 ORDER BY 2 ASC`
      : [];
    const passBySchool = new Map<string, number[]>();
    for (const p of passes) {
      if (n(p.entries) < 10) continue;
      const list = passBySchool.get(p.schoolId) ?? [];
      list.push(pct(n(p.passes), n(p.entries))!);
      passBySchool.set(p.schoolId, list);
    }

    // Attendance over the last four weeks against the four weeks before.
    const now = today();
    const att = await this.prisma.$queryRaw<{ schoolId: string; recentMarks: bigint; recentPresent: bigint; earlierMarks: bigint; earlierPresent: bigint }[]>`
      SELECT ca."schoolId",
        count(*) FILTER (WHERE r.date > ${addDays(now, -28)}) AS "recentMarks",
        count(*) FILTER (WHERE r.date > ${addDays(now, -28)} AND m.status <> 'ABSENT') AS "recentPresent",
        count(*) FILTER (WHERE r.date <= ${addDays(now, -28)}) AS "earlierMarks",
        count(*) FILTER (WHERE r.date <= ${addDays(now, -28)} AND m.status <> 'ABSENT') AS "earlierPresent"
      FROM "AttendanceMark" m JOIN "AttendanceRegister" r ON r.id = m."registerId" JOIN "ClassArm" ca ON ca.id = r."classArmId"
      WHERE ca."schoolId" IN (${ids}) AND r.date > ${addDays(now, -56)} AND r.date <= ${now}
      GROUP BY 1`;
    const attBySchool = new Map(att.map((a) => [a.schoolId, a]));

    // High-risk pupils per school.
    const pupils = await this.pupils(session.id, { schoolIds: schools.map((s) => s.id) });
    const sig = await this.signals(pupils, term);
    const high = new Map<string, number>();
    const roll = new Map<string, number>();
    for (const p of pupils) {
      roll.set(p.schoolId, (roll.get(p.schoolId) ?? 0) + 1);
      if (pupilRisk(sig.get(p.studentId)!).level === 'HIGH') high.set(p.schoolId, (high.get(p.schoolId) ?? 0) + 1);
    }

    const rows = schools
      .map((s) => {
        const a = attBySchool.get(s.id);
        const recent = a && n(a.recentMarks) >= 20 ? pct(n(a.recentPresent), n(a.recentMarks)) : null;
        const earlier = a && n(a.earlierMarks) >= 20 ? pct(n(a.earlierPresent), n(a.earlierMarks)) : null;
        const passRates = passBySchool.get(s.id) ?? [];
        const o = schoolOutlook({ passRates, recentAttendance: recent, earlierAttendance: earlier, highRiskPupils: high.get(s.id) ?? 0, pupils: roll.get(s.id) ?? 0 });
        return { ...s, level: o.level, reasons: o.reasons, projectedPassRate: o.projectedPassRate, passRates, attendanceLast4Weeks: recent, attendancePrevious4Weeks: earlier, highRiskPupils: high.get(s.id) ?? 0, pupils: roll.get(s.id) ?? 0, points: o.points };
      })
      .filter((x) => x.level !== 'LOW')
      .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name))
      .map(({ points: _p, ...x }) => x);
    return {
      model: EARLY_WARNING_MODEL,
      session: session.name,
      term: term ? termName(term.number) : null,
      schools: rows.slice(0, 200),
      counts: { HIGH: rows.filter((x) => x.level === 'HIGH').length, MEDIUM: rows.filter((x) => x.level === 'MEDIUM').length, checked: schools.length },
    };
  }
}
