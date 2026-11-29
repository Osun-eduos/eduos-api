import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role, SheetStatus } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { className } from '../common/classes';
import { subjectName, termName } from '../common/results';
import { isOversight, seesLga } from '../common/scope';
import { currentTerm } from '../common/session';
import { PrismaService } from '../prisma/prisma.service';
import { checkSheet, Finding, SheetComponent } from './integrity';

const sheetInclude = {
  term: true,
  scores: { select: { studentId: true, marks: true, total: true, updatedAt: true } },
  classSubject: { include: { classArm: { include: { school: { select: { id: true, name: true, lga: true } } } } } },
} satisfies Prisma.ScoreSheetInclude;
type SheetRow = Prisma.ScoreSheetGetPayload<{ include: typeof sheetInclude }>;

const summary = (f: Finding[]) => ({ high: f.filter((x) => x.severity === 'high').length, medium: f.filter((x) => x.severity === 'medium').length, info: f.filter((x) => x.severity === 'info').length });

/** Integrity checks on score sheets, for the school before approval and for oversight after release. */
@Injectable()
export class IntegrityService {
  constructor(private readonly prisma: PrismaService) {}

  private async canSee(actor: AuthUser, sheet: SheetRow) {
    const ca = sheet.classSubject.classArm;
    if (actor.role === Role.SCHOOL_ADMIN && ca.schoolId === actor.schoolId) return;
    if (actor.role === Role.TEACHER && (sheet.classSubject.teacherId === actor.id || ca.classTeacherId === actor.id)) return;
    if (isOversight(actor) && seesLga(actor, ca.school.lga)) {
      const released = await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: ca.id, termId: sheet.termId } } });
      if (released) return;
    }
    throw new NotFoundException('Score sheet not found.');
  }

  private async run(sheet: SheetRow) {
    const ca = sheet.classSubject.classArm;
    const [roll, others] = await Promise.all([
      this.prisma.classPlacement.findMany({ where: { classArmId: ca.id, student: { enrolments: { some: { schoolId: ca.schoolId, leftOn: null, admittedOn: { lte: sheet.term.endDate } } } } }, select: { studentId: true } }),
      this.prisma.scoreSheet.findMany({
        where: { termId: sheet.termId, classSubject: { classArmId: ca.id }, id: { not: sheet.id } },
        select: { classSubject: { select: { subjectCode: true } }, scores: { select: { studentId: true, total: true } } },
      }),
    ]);
    const ids = sheet.scores.map((s) => s.studentId);
    const previous = new Map<string, number>();
    if (ids.length) {
      const prev = await this.prisma.$queryRaw<{ studentId: string; total: number }[]>`
        SELECT DISTINCT ON (s."studentId") s."studentId", s.total
        FROM "Score" s JOIN "ScoreSheet" sh ON sh.id = s."sheetId" JOIN "Term" t ON t.id = sh."termId" JOIN "ClassSubject" cs ON cs.id = sh."classSubjectId"
        WHERE s."studentId" IN (${Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`))}) AND cs."subjectCode" = ${sheet.classSubject.subjectCode}
          AND sh.status = 'APPROVED' AND s.total IS NOT NULL AND t."startDate" < ${sheet.term.startDate}
        ORDER BY s."studentId", t."startDate" DESC`;
      for (const p of prev) previous.set(p.studentId, p.total);
    }
    const findings = checkSheet({
      components: sheet.term.components as unknown as SheetComponent[],
      scores: sheet.scores.map((s) => ({ studentId: s.studentId, marks: s.marks as Record<string, number | null>, total: s.total, updatedAt: s.updatedAt })),
      roll: roll.map((r) => r.studentId),
      submittedAt: sheet.status === SheetStatus.DRAFT ? null : sheet.submittedAt,
      previous,
      otherSheets: others.map((o) => ({ subject: subjectName(o.classSubject.subjectCode), totals: new Map(o.scores.filter((x) => x.total !== null).map((x) => [x.studentId, x.total!])) })),
    });
    return findings;
  }

  /** One sheet's findings, with pupil names for the people who can see them. */
  async sheet(actor: AuthUser, sheetId: string) {
    const sheet = await this.prisma.scoreSheet.findUnique({ where: { id: sheetId }, include: sheetInclude });
    if (!sheet) throw new NotFoundException('Score sheet not found.');
    await this.canSee(actor, sheet);
    const findings = await this.run(sheet);
    const ids = [...new Set(findings.flatMap((f) => f.studentIds))];
    const names = new Map((await this.prisma.student.findMany({ where: { id: { in: ids } }, select: { id: true, surname: true, firstName: true } })).map((s) => [s.id, `${s.surname} ${s.firstName}`]));
    const ca = sheet.classSubject.classArm;
    return {
      sheetId: sheet.id,
      subject: subjectName(sheet.classSubject.subjectCode),
      class: className(ca.level, ca.arm),
      term: termName(sheet.term.number),
      status: sheet.status,
      summary: summary(findings),
      findings: findings.map((f) => ({ ...f, students: f.studentIds.slice(0, 30).map((id) => ({ id, name: names.get(id) ?? 'Unknown' })) })),
    };
  }

  /** Findings for every submitted sheet waiting for the school administrator this term (the approval list). */
  async pending(actor: AuthUser) {
    if (actor.role !== Role.SCHOOL_ADMIN) throw new ForbiddenException('Only the school administrator approves score sheets.');
    const term = await currentTerm(this.prisma);
    if (!term) return { term: null, sheets: [] };
    const sheets = await this.prisma.scoreSheet.findMany({
      where: { termId: term.id, status: { in: [SheetStatus.SUBMITTED, SheetStatus.APPROVED] }, classSubject: { classArm: { schoolId: actor.schoolId! } } },
      include: sheetInclude,
      take: 400,
    });
    const out = [];
    for (const s of sheets) {
      const f = await this.run(s);
      out.push({ sheetId: s.id, classSubjectId: s.classSubjectId, classId: s.classSubject.classArmId, class: className(s.classSubject.classArm.level, s.classSubject.classArm.arm), subject: subjectName(s.classSubject.subjectCode), status: s.status, summary: summary(f), top: f[0]?.title ?? null });
    }
    return { term: { id: term.id, name: termName(term.number) }, sheets: out.filter((x) => x.summary.high || x.summary.medium).sort((a, b) => b.summary.high - a.summary.high || b.summary.medium - a.summary.medium || a.class.localeCompare(b.class)) };
  }

  /** Every sheet in a class for a term, for the class results page. */
  async forClass(actor: AuthUser, classId: string, termId?: string) {
    const term = termId ? await this.prisma.term.findUnique({ where: { id: termId } }) : await currentTerm(this.prisma);
    if (!term) throw new NotFoundException('Term not found.');
    const c = await this.prisma.classArm.findUnique({ where: { id: classId }, include: { school: { select: { lga: true } } } });
    const released = c ? await this.prisma.classResult.findUnique({ where: { classArmId_termId: { classArmId: c.id, termId: term.id } } }) : null;
    const allowed =
      !!c &&
      ((actor.role === Role.SCHOOL_ADMIN && c.schoolId === actor.schoolId) ||
        (actor.role === Role.TEACHER && c.classTeacherId === actor.id) ||
        (isOversight(actor) && seesLga(actor, c.school.lga) && !!released));
    if (!allowed) throw new NotFoundException('Class not found.');
    const sheets = await this.prisma.scoreSheet.findMany({ where: { termId: term.id, classSubject: { classArmId: classId } }, include: sheetInclude });
    const out = [];
    for (const s of sheets) {
      if (s.status === SheetStatus.DRAFT) continue;
      const f = await this.run(s);
      out.push({ sheetId: s.id, classSubjectId: s.classSubjectId, subject: subjectName(s.classSubject.subjectCode), status: s.status, summary: summary(f), top: f[0]?.title ?? null });
    }
    return { sheets: out.sort((a, b) => b.summary.high - a.summary.high || b.summary.medium - a.summary.medium || a.subject.localeCompare(b.subject)) };
  }
}
