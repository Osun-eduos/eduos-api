import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth-user';
import { subjectByCode, subjectName } from '../common/results';
import { PrismaService } from '../prisma/prisma.service';
import { PUPILS_PER_SUBJECT_TEACHER } from '../staff/staff-attendance.controller';
import { AiDataService } from './ai-data.service';
import { planMoves, SchoolPlace } from './deployment';
import { LlmService } from './llm.service';

export const DEPLOYMENT_ROLES: Role[] = [Role.MINISTRY_ADMIN, Role.MINISTRY_OFFICER, Role.LGA_OFFICER];

export interface DeploymentQuery {
  lga?: string;
  subject?: string;
  withinLga?: boolean;
  maxKm?: number;
}

/** Teacher deployment advice: postings that would close subject shortages. */
@Injectable()
export class DeploymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly data: AiDataService,
    private readonly llm: LlmService,
    private readonly audit: AuditService,
  ) {}

  async plan(actor: AuthUser, q: DeploymentQuery) {
    if (!DEPLOYMENT_ROLES.includes(actor.role)) throw new ForbiddenException('You do not have access to this.');
    const lga = this.data.area(actor, q.lga);
    const subject = q.subject?.toUpperCase() || null;
    if (subject && !subjectByCode.has(subject)) throw new BadRequestException(`Unknown subject code ${subject}.`);
    // An LGA officer can only move teachers within their LGA.
    const withinLga = !!actor.lga || !!q.withinLga;
    const maxKm = q.maxKm ?? 60;

    // When planning for one LGA, teachers in neighbouring LGAs can still be suggested unless kept within the LGA.
    const poolLga = withinLga ? lga : null;
    const rows = await this.data.teacherSupply(poolLga);
    const schoolsRaw = await this.prisma.school.findMany({ where: { isActive: true, ...(poolLga ? { lga: poolLga } : {}) }, select: { id: true, name: true, lga: true, latitude: true, longitude: true, code: true } });
    const schools = new Map<string, SchoolPlace & { code: string }>(schoolsRaw.map((s) => [s.id, s]));
    const staff = await this.prisma.staff.findMany({
      where: { category: 'TEACHING', status: 'ACTIVE', currentSchoolId: { in: [...schools.keys()] } },
      select: { id: true, surname: true, firstName: true, staffNumber: true, currentSchoolId: true, subjects: true },
    });
    // Shortages only count inside the area asked about; teachers can come from anywhere allowed.
    const focusRows = lga ? rows.filter((r) => schools.get(r.schoolId)?.lga === lga || r.teachers > r.needed) : rows;
    const result = planMoves(
      focusRows,
      schools,
      staff.map((s) => ({ id: s.id, name: `${s.surname} ${s.firstName}`, staffNumber: s.staffNumber, schoolId: s.currentSchoolId!, subjects: s.subjects })),
      { withinLga, maxKm, subject },
    );
    const sch = (id: string) => {
      const s = schools.get(id)!;
      return { id: s.id, name: s.name, code: s.code, lga: s.lga };
    };
    return {
      scope: lga ? `${lga} LGA` : 'Osun State',
      rule: `One subject teacher for every ${PUPILS_PER_SUBJECT_TEACHER} pupils taking the subject (junior and senior secondary).`,
      options: { withinLga, maxKm, subject: subject ? subjectName(subject) : null },
      summary: { shortfallBefore: result.shortfallBefore, shortfallAfter: result.shortfallAfter, closedPct: result.closedPct, moves: result.moves.length },
      bySubject: result.bySubject.map((b) => ({ subject: subjectName(b.code), code: b.code, before: b.before, after: b.after })),
      moves: result.moves.map((m) => ({ staffId: m.staffId, staff: m.staffName, staffNumber: m.staffNumber, subject: subjectName(m.subject), from: sch(m.fromSchoolId), to: sch(m.toSchoolId), distanceKm: m.distanceKm, sameLga: m.sameLga })),
      stillShort: result.remaining
        .filter((r) => !lga || schools.get(r.schoolId)?.lga === lga)
        .map((r) => ({ school: sch(r.schoolId), subject: subjectName(r.code), pupils: r.pupils, needed: r.needed, teachers: r.teachers, afterMoves: r.stillNeeded }))
        .sort((x, y) => y.afterMoves - x.afterMoves)
        .slice(0, 50),
    };
  }

  /** A short written briefing on the plan, for a memo. Sends totals and school names only, never teachers' names. */
  async brief(actor: AuthUser, q: DeploymentQuery, ip: string | null) {
    const p = await this.plan(actor, q);
    const facts = {
      scope: p.scope,
      rule: p.rule,
      options: p.options,
      summary: p.summary,
      bySubject: p.bySubject.slice(0, 15),
      movesBetweenLgas: p.moves.filter((m) => !m.sameLga).length,
      averageDistanceKm: (() => {
        const ds = p.moves.map((m) => m.distanceKm).filter((d): d is number => d !== null);
        return ds.length ? Math.round((ds.reduce((a, b) => a + b, 0) / ds.length) * 10) / 10 : null;
      })(),
      stillShort: p.stillShort.slice(0, 10).map((s) => ({ school: s.school.name, lga: s.school.lga, subject: s.subject, teachersStillNeeded: s.afterMoves })),
    };
    const { message, usage } = await this.llm.chat({
      feature: 'brief',
      userId: actor.id,
      maxTokens: 700,
      messages: [
        {
          role: 'system',
          content:
            'You write short briefing notes for the Honourable Commissioner and senior officers of the Ministry of Education, State of Osun. Plain British English, no jargon, under 220 words. Use only the figures given; never invent any. Structure: one-sentence summary; the subjects with the biggest gaps and how far the suggested postings close them; what remains (where recruitment is needed); one sentence of caution that postings should be checked with schools and teachers before action.',
        },
        { role: 'user', content: JSON.stringify(facts) },
      ],
    });
    await this.audit.record({ actorId: actor.id, action: 'ai.deployment.briefed', targetType: 'ai', meta: { scope: p.scope, moves: p.summary.moves, tokens: usage.promptTokens + usage.completionTokens }, ip });
    return { brief: (message.content ?? '').trim(), plan: p.summary };
  }
}
