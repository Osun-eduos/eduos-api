import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ClassArm, ClassLevel, Prisma, Role, SheetStatus } from '@prisma/client';
import { randomBytes } from 'crypto';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth-user';
import { className, LEVEL_ORDER, levelLabel } from '../common/classes';
import { isoDate, today } from '../common/dates';
import { isOversight, schoolsInScope, seesLga } from '../common/scope';
import { Component, CREDIT_MARK, gradeFor, ordinal, PASS_MARK, rank, round1, scaleFor, subjectName, termName } from '../common/results';
import { currentTerm } from '../common/session';
import { NotificationsService } from '../notifications/notifications.service';
import { SmsService } from '../sms/sms.service';
import { GradingService } from '../grading/grading.service';
import { PrismaService } from '../prisma/prisma.service';
import { StudentsService } from '../students/students.service';
import { Marks, SheetsService } from './sheets.service';

/** Report card codes look like OSE-7K2Q-M4XP; the letters avoid ones easily confused (0/O, 1/I/L). */
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newReportCode() {
  const pick = () => Array.from(randomBytes(4), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  return `OSE-${pick()}-${pick()}`;
}

/**
 * What the third-term report says about moving up. A pass average reads as promoted; anything else is left to the
 * school to decide, so the system never tells a parent their child has been held back.
 */
export function promotion(level: ClassLevel, average: number | null) {
  if (average === null) return null;
  if (average < PASS_MARK) return 'Promotion to be decided by the school';
  if (level === 'PRIMARY_6') return 'Completed primary school';
  if (level === 'JSS_3') return 'Completed junior secondary';
  if (level === 'SSS_3') return 'Completed senior secondary';
  return `Promoted to ${levelLabel(LEVEL_ORDER[LEVEL_ORDER.indexOf(level) + 1])}`;
}

type TermRow = Prisma.TermGetPayload<{ include: { session: true } }>;
const fullName = (s: { surname: string; firstName: string; middleName: string | null }) => [s.surname, s.firstName, s.middleName].filter(Boolean).join(' ');
const avg = (xs: number[]) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

@Injectable()
export class ResultsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sheets: SheetsService,
    private readonly students: StudentsService,
    private readonly notifications: NotificationsService,
    private readonly sms: SmsService,
    private readonly grading: GradingService,
  ) {}

  private async term(termId?: string): Promise<TermRow> {
    const t = termId ? await this.prisma.term.findUnique({ where: { id: termId }, include: { session: true } }) : await currentTerm(this.prisma);
    if (!t) throw new BadRequestException(termId ? 'Term not found.' : 'The Ministry has not set the current term yet.');
    return t;
  }

  /** Every subject's totals for a class and term, with averages and positions. */
  private async compute(c: ClassArm, term: TermRow, approvedOnly: boolean) {
    const [subjects, roll] = await Promise.all([
      this.prisma.classSubject.findMany({
        where: { classArmId: c.id },
        include: {
          teacher: { select: { id: true, fullName: true } },
          sheets: { where: { termId: term.id }, include: { scores: true } },
        },
      }),
      this.sheets.roll(c.id, c.schoolId, term.endDate),
    ]);
    subjects.sort((a, b) => subjectName(a.subjectCode).localeCompare(subjectName(b.subjectCode)));
    const onRoll = new Set(roll.map((p) => p.studentId));
    const subjectRows = subjects.map((s) => {
      const sheet = s.sheets[0];
      const usable = sheet && (!approvedOnly || sheet.status === SheetStatus.APPROVED);
      const scores = new Map<string, { marks: Marks; total: number | null }>();
      if (usable) for (const x of sheet.scores) if (onRoll.has(x.studentId)) scores.set(x.studentId, { marks: x.marks as Marks, total: x.total });
      const totals = [...scores.values()].map((x) => x.total).filter((t): t is number => t !== null);
      const ranked = rank([...scores.entries()], ([, v]) => v.total);
      const positionById = new Map([...ranked].map(([[sid], pos]) => [sid, pos]));
      return {
        classSubjectId: s.id, code: s.subjectCode, name: subjectName(s.subjectCode), teacher: s.teacher,
        sheetId: sheet?.id ?? null, status: sheet?.status ?? null, entered: totals.length,
        scores, positionOf: (id: string) => positionById.get(id) ?? null,
        average: avg(totals), highest: totals.length ? Math.max(...totals) : null, lowest: totals.length ? Math.min(...totals) : null,
      };
    });
    const studentRows = roll
      .map((p) => {
        const totals = Object.fromEntries(subjectRows.map((s) => [s.code, s.scores.get(p.studentId)?.total ?? null])) as Record<string, number | null>;
        const got = Object.values(totals).filter((t): t is number => t !== null);
        return { id: p.studentId, learnerId: p.student.learnerId, fullName: fullName(p.student), totals, total: got.length ? round1(got.reduce((a, b) => a + b, 0)) : null, subjects: got.length, average: avg(got) };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
    const positions = rank(studentRows, (s) => s.average);
    return { subjects: subjectRows, students: studentRows.map((s) => ({ ...s, position: positions.get(s) ?? null })), ranked: positions.size };
  }

  private async classAccess(actor: AuthUser, classId: string, termId?: string) {
    const c = await this.prisma.classArm.findUnique({ where: { id: classId }, include: { school: { select: { id: true, name: true, lga: true } }, classTeacher: { select: { id: true, fullName: true } } } });
    const isSchool = actor.role === Role.SCHOOL_ADMIN && c?.schoolId === actor.schoolId;
    const isClassTeacher = actor.role === Role.TEACHER && c?.classTeacherId === actor.id;
    if (!c || !(isSchool || isClassTeacher || seesLga(actor, c.school.lga))) throw new NotFoundException('Class not found.');
    const term = await this.term(termId);
    if (term.sessionId !== c.sessionId) throw new BadRequestException(`${className(c.level, c.arm)} belongs to a different session from that term.`);
    const released = await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: c.id, termId: term.id } }, include: { releasedBy: { select: { fullName: true } } } });
    if (isOversight(actor) && !released) throw new NotFoundException('These results have not been released yet.');
    return { c, term, released, isSchool, isClassTeacher };
  }

  /** The class broadsheet: each student's total in each subject, average and position, plus what is still needed before release. */
  async classResults(actor: AuthUser, classId: string, termId?: string) {
    const { c, term, released, isSchool, isClassTeacher } = await this.classAccess(actor, classId, termId);
    const data = await this.compute(c, term, !!released);
    const remarks = await this.prisma.reportRemark.findMany({ where: { classArmId: c.id, termId: term.id } });
    const remarkOf = new Map(remarks.map((r) => [r.studentId, r]));
    const blockers: string[] = [];
    if (!data.subjects.length) blockers.push('Add the subjects this class takes.');
    if (!data.students.length) blockers.push('There are no students in this class.');
    const notApproved = data.subjects.filter((s) => s.status !== SheetStatus.APPROVED);
    if (notApproved.length) blockers.push(`Approve every subject's scores. Not approved yet: ${notApproved.map((s) => s.name).join(', ')}.`);
    const open = term.isCurrent && !released;
    return {
      class: { id: c.id, name: className(c.level, c.arm), level: c.level, school: c.school, classTeacher: c.classTeacher },
      term: { id: term.id, name: termName(term.number), session: term.session.name, isCurrent: term.isCurrent, showPositions: term.showPositions },
      released: released ? { by: released.releasedBy.fullName, at: released.releasedAt } : null,
      canRelease: isSchool && open && !blockers.length,
      blockers: released ? [] : blockers,
      canEditTeacherRemarks: open && (isSchool || isClassTeacher),
      canEditPrincipalRemarks: open && isSchool,
      subjects: data.subjects.map(({ scores: _s, positionOf: _p, ...s }) => s),
      students: data.students.map((s) => ({
        ...s,
        teacherRemark: remarkOf.get(s.id)?.teacherRemark ?? null,
        principalRemark: remarkOf.get(s.id)?.principalRemark ?? null,
      })),
    };
  }

  async saveRemarks(actor: AuthUser, dto: { classId: string; remarks: { studentId: string; teacherRemark?: string | null; principalRemark?: string | null }[] }, ip: string | null) {
    const { c, term, released, isSchool, isClassTeacher } = await this.classAccess(actor, dto.classId);
    if (!isSchool && !isClassTeacher) throw new ForbiddenException('Only the class teacher or the school administrator can write remarks.');
    if (released) throw new ForbiddenException('These results have been released.');
    const roll = new Set((await this.sheets.roll(c.id, c.schoolId, term.endDate)).map((p) => p.studentId));
    for (const r of dto.remarks) {
      if (!roll.has(r.studentId)) throw new BadRequestException(`A student in the list is not in ${className(c.level, c.arm)}.`);
      if (r.principalRemark !== undefined && !isSchool) throw new ForbiddenException("Only the school administrator can write the principal's remark.");
    }
    await this.prisma.$transaction(async (tx) => {
      for (const r of dto.remarks) {
        const data: Prisma.ReportRemarkUncheckedUpdateInput = {};
        if (r.teacherRemark !== undefined) data.teacherRemark = r.teacherRemark || null;
        if (r.principalRemark !== undefined) data.principalRemark = r.principalRemark || null;
        await tx.reportRemark.upsert({
          where: { studentId_termId: { studentId: r.studentId, termId: term.id } },
          create: { studentId: r.studentId, termId: term.id, classArmId: c.id, teacherRemark: r.teacherRemark || null, principalRemark: r.principalRemark || null },
          update: { ...data, classArmId: c.id },
        });
      }
      await this.audit.record({ actorId: actor.id, action: 'remarks.saved', targetType: 'class', targetId: c.id, schoolId: c.schoolId, meta: { class: className(c.level, c.arm), term: termName(term.number), students: dto.remarks.length }, ip }, tx);
    });
    return this.classResults(actor, c.id);
  }

  async release(actor: AuthUser, classId: string, ip: string | null) {
    const r = await this.classResults(actor, classId);
    if (actor.role !== Role.SCHOOL_ADMIN) throw new ForbiddenException('Only the school administrator can release results.');
    if (r.released) throw new BadRequestException('These results have already been released.');
    if (!r.term.isCurrent) throw new BadRequestException('Results can only be released in the current term.');
    if (r.blockers.length) throw new BadRequestException(r.blockers.join(' '));
    await this.prisma.classResult.create({ data: { classArmId: classId, termId: r.term.id, releasedById: actor.id } });
    await this.audit.record({ actorId: actor.id, action: 'results.released', targetType: 'class', targetId: classId, schoolId: r.class.school.id, meta: { class: r.class.name, term: r.term.name, session: r.term.session, students: r.students.length }, ip });
    // Telling parents must never undo a release.
    await this.tellParents(r.class.school.id, r.students.map((s) => s.id), r.term).catch((e) => console.error('Parents could not be told about released results', e));
    return this.classResults(actor, classId);
  }

  /** Each parent gets a notification per child, and a text if the school sends results texts. */
  private async tellParents(schoolId: string, studentIds: string[], term: { id: string; name: string; session: string }) {
    const [students, school, links] = await Promise.all([
      this.prisma.student.findMany({ where: { id: { in: studentIds } }, select: { id: true, firstName: true, surname: true } }),
      this.prisma.school.findUniqueOrThrow({ where: { id: schoolId }, select: { resultsSms: true } }),
      this.notifications.parentsOf(studentIds),
    ]);
    const name = new Map(students.map((s) => [s.id, `${s.firstName} ${s.surname}`]));
    const texts = [];
    for (const l of links) {
      const child = name.get(l.studentId)!;
      await this.notifications.notify([l.parent.id], {
        kind: 'RESULTS', title: 'Report card ready', body: `${child}'s ${term.name} report card for ${term.session} is ready.`,
        link: `/report-card/${l.studentId}?term=${term.id}`, studentId: l.studentId, key: `results:${l.studentId}:${term.id}`,
      });
      if (school.resultsSms && l.parent.phone) {
        texts.push({ to: l.parent.phone, parentId: l.parent.id, studentId: l.studentId, schoolId, body: `${child}'s ${term.name} report card is ready. Sign in to Osun EduOS to see it. - Osun EduOS` });
      }
    }
    if (texts.length) await this.sms.queue('RESULTS', texts);
  }

  /** Terms a student has report cards for. Parents and the Ministry see released results only; the school and class teacher can preview. */
  async reportCardTerms(actor: AuthUser, studentId: string) {
    await this.students.assertCanView(actor, studentId);
    const placements = await this.prisma.classPlacement.findMany({
      where: { studentId },
      include: { classArm: { include: { results: { include: { term: { include: { session: true } } } } } } },
    });
    const current = await currentTerm(this.prisma);
    const out: { termId: string; name: string; session: string; className: string; released: boolean }[] = [];
    for (const p of placements) {
      for (const r of p.classArm.results) out.push({ termId: r.termId, name: termName(r.term.number), session: r.term.session.name, className: className(p.classArm.level, p.classArm.arm), released: true });
      const preview =
        current && current.sessionId === p.sessionId && !p.classArm.results.some((r) => r.termId === current.id) &&
        ((actor.role === Role.SCHOOL_ADMIN && p.classArm.schoolId === actor.schoolId) || (actor.role === Role.TEACHER && p.classArm.classTeacherId === actor.id));
      if (preview) out.push({ termId: current.id, name: termName(current.number), session: current.session.name, className: className(p.classArm.level, p.classArm.arm), released: false });
    }
    return out.sort((a, b) => b.session.localeCompare(a.session) || b.name.localeCompare(a.name));
  }

  /** A student's average in each released term, oldest first, for the parent portal's progress chart. */
  async progress(actor: AuthUser, studentId: string) {
    await this.students.assertCanView(actor, studentId);
    const placements = await this.prisma.classPlacement.findMany({
      where: { studentId },
      include: { classArm: { include: { results: { include: { term: { include: { session: true } } } } } } },
    });
    const out: { termId: string; term: string; session: string; className: string; average: number | null; position: string | null; startDate: Date }[] = [];
    for (const p of placements) {
      for (const r of p.classArm.results) {
        const data = await this.compute(p.classArm, r.term, true);
        const me = data.students.find((x) => x.id === studentId);
        out.push({
          termId: r.termId, term: termName(r.term.number), session: r.term.session.name, className: className(p.classArm.level, p.classArm.arm),
          average: me?.average ?? null, position: r.term.showPositions && me?.position ? `${ordinal(me.position)} of ${data.ranked}` : null, startDate: r.term.startDate,
        });
      }
    }
    return out.sort((a, b) => a.startDate.getTime() - b.startDate.getTime()).slice(-9).map(({ startDate: _d, ...x }) => x);
  }

  async reportCard(actor: AuthUser, studentId: string, termId?: string) {
    await this.students.assertCanView(actor, studentId);
    const term = await this.term(termId);
    const placement = await this.prisma.classPlacement.findUnique({
      where: { studentId_sessionId: { studentId, sessionId: term.sessionId } },
      include: { classArm: { include: { school: { select: { id: true, name: true, code: true, lga: true, address: true } }, classTeacher: { select: { fullName: true } } } } },
    });
    if (!placement) throw new NotFoundException(`This student was not in a class in ${term.session.name}.`);
    const c = placement.classArm;
    const released = await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: c.id, termId: term.id } } });
    const canPreview = (actor.role === Role.SCHOOL_ADMIN && c.schoolId === actor.schoolId) || (actor.role === Role.TEACHER && c.classTeacherId === actor.id);
    if (!released && !canPreview) throw new NotFoundException('This report card has not been released yet.');

    await this.grading.refresh();
    const data = await this.compute(c, term, !!released);
    const me = data.students.find((s) => s.id === studentId);
    if (!me) throw new NotFoundException('This student has no results for that term.');
    const components = term.components as unknown as Component[];
    const [student, remark, marks, nextTerm] = await Promise.all([
      this.prisma.student.findUniqueOrThrow({ where: { id: studentId } }),
      this.prisma.reportRemark.findUnique({ where: { studentId_termId: { studentId, termId: term.id } } }),
      this.prisma.attendanceMark.findMany({ where: { studentId, register: { date: { gte: term.startDate, lte: term.endDate } } }, select: { status: true } }),
      this.prisma.term.findUnique({ where: { sessionId_number: { sessionId: term.sessionId, number: term.number + 1 } } }),
    ]);
    const att = { PRESENT: 0, LATE: 0, ABSENT: 0, EXCUSED: 0 };
    marks.forEach((m) => att[m.status]++);
    const attMarked = marks.length;
    const enrolment = await this.prisma.enrolment.findFirst({ where: { studentId, schoolId: c.schoolId }, orderBy: { admittedOn: 'desc' } });

    return {
      released: !!released,
      student: { id: student.id, learnerId: student.learnerId, fullName: fullName(student), sex: student.sex, dateOfBirth: isoDate(student.dateOfBirth), admissionNumber: enrolment?.admissionNumber ?? null },
      school: c.school,
      class: { id: c.id, name: className(c.level, c.arm), classTeacher: c.classTeacher?.fullName ?? null, students: data.students.length },
      term: { id: term.id, name: termName(term.number), session: term.session.name, startDate: isoDate(term.startDate), endDate: isoDate(term.endDate), components, showPositions: term.showPositions },
      subjects: data.subjects
        .filter((s) => s.scores.has(studentId))
        .map((s) => {
          const sc = s.scores.get(studentId)!;
          const g = gradeFor(c.level, sc.total, term.sssGrading);
          return {
            code: s.code, name: s.name, marks: sc.marks, total: sc.total, grade: g?.grade ?? null, remark: g?.remark ?? null,
            classAverage: s.average, highest: s.highest, lowest: s.lowest,
            position: term.showPositions ? s.positionOf(studentId) : null,
          };
        }),
      summary: {
        subjects: me.subjects,
        total: me.total,
        average: me.average,
        position: term.showPositions && me.position ? ordinal(me.position) : null,
        outOf: data.ranked,
        classAverage: avg(data.students.map((s) => s.average).filter((a): a is number => a !== null)),
      },
      attendance: { ...att, marked: attMarked, rate: attMarked ? round1(((att.PRESENT + att.LATE) / attMarked) * 100) : null },
      remarks: { teacher: remark?.teacherRemark ?? null, principal: remark?.principalRemark ?? null },
      gradingScale: scaleFor(c.level, term.sssGrading),
      overallGrade: me.average === null ? null : gradeFor(c.level, me.average, term.sssGrading),
      promotion: term.number === 3 ? promotion(c.level, me.average) : null,
      verificationCode: released ? await this.codeFor(studentId, term.id) : null,
      nextTermBegins: nextTerm ? isoDate(nextTerm.startDate) : null,
    };
  }

  /** The report card's verification code, made the first time a released card is opened. */
  private async codeFor(studentId: string, termId: string) {
    const found = await this.prisma.reportCode.findUnique({ where: { studentId_termId: { studentId, termId } } });
    if (found) return found.code;
    for (let i = 0; i < 5; i++) {
      const code = newReportCode();
      try {
        return (await this.prisma.reportCode.create({ data: { code, studentId, termId } })).code;
      } catch (e) {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
        const again = await this.prisma.reportCode.findUnique({ where: { studentId_termId: { studentId, termId } } });
        if (again) return again.code;
      }
    }
    throw new Error('Could not make a verification code.');
  }

  /** Public check of a report card code: enough to confirm a printed card matches EduOS, no contact details. */
  async verify(code: string) {
    const row = await this.prisma.reportCode.findUnique({ where: { code: code.trim().toUpperCase() } });
    if (!row) throw new NotFoundException('No report card has this code. Check it was typed correctly.');
    const term = await this.term(row.termId);
    const placement = await this.prisma.classPlacement.findUnique({
      where: { studentId_sessionId: { studentId: row.studentId, sessionId: term.sessionId } },
      include: { classArm: { include: { school: { select: { id: true, name: true, code: true, lga: true, address: true } } } } },
    });
    const released = placement && (await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: placement.classArmId, termId: term.id } } }));
    if (!placement || !released) throw new NotFoundException('No report card has this code. Check it was typed correctly.');
    await this.grading.refresh();
    const c = placement.classArm;
    const data = await this.compute(c, term, true);
    const me = data.students.find((s) => s.id === row.studentId);
    const student = await this.prisma.student.findUniqueOrThrow({ where: { id: row.studentId } });
    const enrolment = await this.prisma.enrolment.findFirst({ where: { studentId: row.studentId, schoolId: c.schoolId }, orderBy: { admittedOn: 'desc' } });
    return {
      code: row.code,
      student: { fullName: fullName(student), learnerId: student.learnerId, admissionNumber: enrolment?.admissionNumber ?? null },
      school: { name: c.school.name, code: c.school.code, lga: c.school.lga },
      class: className(c.level, c.arm),
      term: { name: termName(term.number), session: term.session.name },
      releasedAt: released.releasedAt,
      average: me?.average ?? null,
      overallGrade: me?.average != null ? gradeFor(c.level, me.average, term.sssGrading)?.grade ?? null : null,
      position: term.showPositions && me?.position ? `${ordinal(me.position)} of ${data.ranked}` : null,
      subjects: data.subjects.filter((s) => s.scores.has(row.studentId)).map((s) => {
        const t = s.scores.get(row.studentId)!.total;
        return { name: s.name, total: t, grade: gradeFor(c.level, t, term.sssGrading)?.grade ?? null };
      }),
    };
  }

  /**
   * How a class did, subject by subject, with the grade spread, the class ranking and how the other arms of the same
   * level compare. Schools and class teachers see it live as scores come in; oversight users see released results.
   */
  async analysis(actor: AuthUser, classId: string, termId?: string) {
    const { c, term } = await this.classAccess(actor, classId, termId);
    await this.grading.refresh();
    const approvedOnly = isOversight(actor);
    const scale = scaleFor(c.level, term.sssGrading);
    const data = await this.compute(c, term, approvedOnly);
    const students = data.students.length;
    const subjects = data.subjects.map((s) => {
      const totals = [...s.scores.values()].map((x) => x.total).filter((t): t is number => t !== null);
      const dist = Object.fromEntries(scale.map((b) => [b.grade, 0]));
      for (const t of totals) dist[gradeFor(c.level, t, term.sssGrading)!.grade]++;
      return {
        code: s.code, name: s.name, teacher: s.teacher?.fullName ?? null, status: s.status, scored: totals.length, students,
        mean: s.average, highest: s.highest, lowest: s.lowest,
        passRate: totals.length ? round1((totals.filter((t) => t >= PASS_MARK).length / totals.length) * 100) : null,
        distribution: dist,
      };
    });
    const ranked = data.students.filter((x) => x.average !== null).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const averages = ranked.map((x) => x.average!);
    const withMean = subjects.filter((x) => x.mean !== null);
    const weakest = withMean.length ? withMean.reduce((a, b) => (b.mean! < a.mean! ? b : a)) : null;

    // Other arms of the same level at the school, this session.
    const arms = await this.prisma.classArm.findMany({ where: { schoolId: c.schoolId, sessionId: c.sessionId, level: c.level }, orderBy: { arm: 'asc' } });
    const compared: { id: string; name: string; means: Record<string, number | null>; average: number | null }[] = [];
    for (const a of arms) {
      if (approvedOnly && !(await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: a.id, termId: term.id } } }))) continue;
      const d = a.id === c.id ? data : await this.compute(a, term, approvedOnly);
      const avgs = d.students.map((x) => x.average).filter((x): x is number => x !== null);
      compared.push({ id: a.id, name: className(a.level, a.arm), means: Object.fromEntries(d.subjects.map((x) => [x.code, x.average])), average: avg(avgs) });
    }
    return {
      class: { id: c.id, name: className(c.level, c.arm), level: c.level, school: c.school },
      term: { id: term.id, name: termName(term.number), session: term.session.name, showPositions: term.showPositions },
      live: !approvedOnly,
      scale,
      summary: {
        students,
        average: avg(averages),
        passRate: averages.length ? round1((averages.filter((a) => a >= PASS_MARK).length / averages.length) * 100) : null,
        top: ranked[0] ? { id: ranked[0].id, fullName: ranked[0].fullName, average: ranked[0].average } : null,
        weakestSubject: weakest ? { code: weakest.code, name: weakest.name, mean: weakest.mean } : null,
      },
      subjects,
      ranking: ranked.map((x) => ({ id: x.id, fullName: x.fullName, average: x.average, position: x.position ? ordinal(x.position) : null, grade: gradeFor(c.level, x.average, term.sssGrading)?.grade ?? null })),
      arms: { subjects: subjects.map((x) => ({ code: x.code, name: x.name })), rows: compared },
    };
  }

  /**
   * Where each school is with the term's results: released to parents and the Ministry, waiting for the school's
   * approval, still with teachers, or not started. Also the latest releases, for the dashboard.
   */
  async submissions(actor: AuthUser, termId?: string) {
    if (!isOversight(actor)) throw new ForbiddenException('You do not have access to this.');
    const term = await this.term(termId);
    const lga = actor.lga ?? null;
    const classes = await this.prisma.$queryRaw<{ schoolId: string; classes: bigint; released: bigint; lastRelease: Date | null }[]>`
      SELECT ca."schoolId", count(*) AS classes, count(cr.id) AS released, max(cr."releasedAt") AS "lastRelease"
      FROM "ClassArm" ca JOIN "School" s ON s.id = ca."schoolId"
      LEFT JOIN "ClassResult" cr ON cr."classArmId" = ca.id AND cr."termId" = ${term.id}::uuid
      WHERE ca."sessionId" = ${term.sessionId}::uuid AND s."isActive" AND (${lga}::text IS NULL OR s.lga = ${lga})
      GROUP BY ca."schoolId"`;
    const sheets = await this.prisma.$queryRaw<{ schoolId: string; status: string; n: bigint }[]>`
      SELECT ca."schoolId", ss.status::text AS status, count(*) AS n
      FROM "ScoreSheet" ss JOIN "ClassSubject" cs ON cs.id = ss."classSubjectId" JOIN "ClassArm" ca ON ca.id = cs."classArmId"
      JOIN "School" s ON s.id = ca."schoolId"
      LEFT JOIN "ClassResult" cr ON cr."classArmId" = ca.id AND cr."termId" = ss."termId"
      WHERE ss."termId" = ${term.id}::uuid AND cr.id IS NULL AND (${lga}::text IS NULL OR s.lga = ${lga})
      GROUP BY ca."schoolId", ss.status`;
    const schools = await this.prisma.school.findMany({ where: { isActive: true, ...schoolsInScope(actor) }, select: { id: true, name: true, code: true, lga: true }, orderBy: [{ lga: 'asc' }, { name: 'asc' }] });
    const byClass = new Map(classes.map((r) => [r.schoolId, r]));
    const bySheet = new Map<string, Record<string, number>>();
    for (const r of sheets) {
      if (!bySheet.has(r.schoolId)) bySheet.set(r.schoolId, {});
      bySheet.get(r.schoolId)![r.status] = Number(r.n);
    }
    const rows = schools.map((s) => {
      const c = byClass.get(s.id);
      const st = bySheet.get(s.id) ?? {};
      const total = Number(c?.classes ?? 0);
      const released = Number(c?.released ?? 0);
      const status =
        total && released === total ? 'RELEASED'
        : released ? 'PARTLY_RELEASED'
        : st.SUBMITTED ? 'AWAITING_APPROVAL'
        : st.DRAFT || st.RETURNED ? 'WITH_TEACHERS'
        // Every started sheet is approved but nothing is released yet: the school only needs to release.
        : st.APPROVED ? 'AWAITING_RELEASE'
        : 'NOT_STARTED';
      return { ...s, classes: total, released, sheets: { draft: (st.DRAFT ?? 0) + (st.RETURNED ?? 0), submitted: st.SUBMITTED ?? 0, approved: st.APPROVED ?? 0 }, status, lastRelease: c?.lastRelease ?? null };
    });
    const latest = await this.prisma.classResult.findMany({
      where: { termId: term.id, classArm: { school: { isActive: true, ...schoolsInScope(actor) } } },
      orderBy: { releasedAt: 'desc' },
      take: 10,
      include: { classArm: { include: { school: { select: { id: true, name: true, lga: true } }, _count: { select: { placements: true } } } } },
    });
    const done = rows.filter((r) => r.status === 'RELEASED').length;
    const count = (k: string) => rows.filter((r) => r.status === k).length;
    return {
      term: { id: term.id, name: termName(term.number), session: term.session.name, isCurrent: term.isCurrent, resultsDueOn: isoDate(term.resultsDueOn), scoresClosed: !!term.scoresClosedAt },
      summary: {
        schools: rows.length, released: done, percent: rows.length ? round1((done / rows.length) * 100) : null,
        partlyReleased: count('PARTLY_RELEASED'), awaitingApproval: count('AWAITING_APPROVAL'), awaitingRelease: count('AWAITING_RELEASE'), withTeachers: count('WITH_TEACHERS'), notStarted: count('NOT_STARTED'),
        overdue: !!term.resultsDueOn && term.resultsDueOn < today() && done < rows.length,
      },
      schools: rows,
      latest: latest.map((r) => ({ at: r.releasedAt, school: r.classArm.school, class: className(r.classArm.level, r.classArm.arm), students: r.classArm._count.placements })),
    };
  }

  /** Released results across schools (Ministry) or for one school: averages and pass rates by school and by subject. */
  async summary(actor: AuthUser, termId?: string, schoolId?: string) {
    const term = await this.term(termId);
    const scope = actor.role === Role.SCHOOL_ADMIN ? actor.schoolId! : schoolId;
    if (!isOversight(actor) && actor.role !== Role.SCHOOL_ADMIN) throw new ForbiddenException('You do not have access to this.');
    const released = await this.prisma.classResult.findMany({
      where: { termId: term.id, classArm: { ...(scope ? { schoolId: scope } : {}), ...(isOversight(actor) && actor.lga ? { school: schoolsInScope(actor) } : {}) } },
      include: { classArm: { include: { school: { select: { id: true, name: true, lga: true } } } } },
    });
    const classIds = released.map((r) => r.classArmId);
    const scores = await this.prisma.score.findMany({
      where: { total: { not: null }, sheet: { termId: term.id, status: SheetStatus.APPROVED, classSubject: { classArmId: { in: classIds } } } },
      select: { total: true, studentId: true, sheet: { select: { classSubject: { select: { subjectCode: true, classArm: { select: { schoolId: true, level: true } } } } } } },
    });
    const schools = new Map<string, { id: string; name: string; lga: string; classes: number; students: Set<string>; totals: number[] }>();
    for (const r of released) {
      const s = r.classArm.school;
      if (!schools.has(s.id)) schools.set(s.id, { ...s, classes: 0, students: new Set(), totals: [] });
      schools.get(s.id)!.classes++;
    }
    const subjects = new Map<string, number[]>();
    for (const x of scores) {
      const sch = schools.get(x.sheet.classSubject.classArm.schoolId)!;
      sch.students.add(x.studentId);
      sch.totals.push(x.total!);
      const code = x.sheet.classSubject.subjectCode;
      if (!subjects.has(code)) subjects.set(code, []);
      subjects.get(code)!.push(x.total!);
    }
    const rate = (xs: number[], min: number) => (xs.length ? round1((xs.filter((t) => t >= min).length / xs.length) * 100) : null);
    return {
      term: { id: term.id, name: termName(term.number), session: term.session.name },
      passMark: PASS_MARK,
      creditMark: CREDIT_MARK,
      schools: [...schools.values()]
        .map((s) => ({ id: s.id, name: s.name, lga: s.lga, classesReleased: s.classes, students: s.students.size, entries: s.totals.length, average: avg(s.totals), passRate: rate(s.totals, PASS_MARK), creditRate: rate(s.totals, CREDIT_MARK) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      subjects: [...subjects.entries()]
        .map(([code, xs]) => ({ code, name: subjectName(code), entries: xs.length, average: avg(xs), passRate: rate(xs, PASS_MARK), creditRate: rate(xs, CREDIT_MARK) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /** Score sheets waiting for the school administrator, for the home screen. */
  async awaitingApproval(actor: AuthUser) {
    const term = await currentTerm(this.prisma);
    if (!term || actor.role !== Role.SCHOOL_ADMIN) return 0;
    return this.prisma.scoreSheet.count({ where: { termId: term.id, status: SheetStatus.SUBMITTED, classSubject: { classArm: { schoolId: actor.schoolId! } } } });
  }
}
