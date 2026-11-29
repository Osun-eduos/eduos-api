import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth-user';
import { PASS_MARK } from '../common/results';
import { currentTerm } from '../common/session';
import { PrismaService } from '../prisma/prisma.service';
import { ResultsService } from '../results/results.service';
import { EarlyWarningService } from './early-warning.service';
import { LlmService, parseJsonReply } from './llm.service';

const BATCH = 20;
const MAX_LENGTH = 300;

export type RemarkKind = 'teacher' | 'principal';
export type RemarkTone = 'warm' | 'formal';

/**
 * Drafts report-card remarks for a class. The model never sees a pupil's name, learner ID or school: each pupil is
 * "P1", "P2"… with their sex (for pronouns), subject totals and attendance, and writes "{NAME}" where the name goes.
 * The first name is put in here, on the server. Drafts are returned for the teacher to edit; nothing is saved.
 */
@Injectable()
export class RemarksService {
  constructor(
    private readonly llm: LlmService,
    private readonly results: ResultsService,
    private readonly warning: EarlyWarningService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async draft(actor: AuthUser, dto: { classId: string; kind: RemarkKind; tone?: RemarkTone; studentIds?: string[] }, ip: string | null) {
    const r = await this.results.classResults(actor, dto.classId);
    if (dto.kind === 'teacher' && !r.canEditTeacherRemarks) throw new ForbiddenException("Only the class teacher or the school administrator can write class teachers' remarks, before the results are released.");
    if (dto.kind === 'principal' && !r.canEditPrincipalRemarks) throw new ForbiddenException("Only the school administrator can write the principal's remarks, before the results are released.");
    const wanted = dto.studentIds?.length ? new Set(dto.studentIds) : null;
    const students = r.students.filter((s) => (!wanted || wanted.has(s.id)) && s.subjects > 0);
    if (!students.length) throw new BadRequestException('There are no pupils with scores to write remarks for yet.');

    const [people, term] = await Promise.all([
      this.prisma.student.findMany({ where: { id: { in: students.map((s) => s.id) } }, select: { id: true, firstName: true, sex: true } }),
      currentTerm(this.prisma),
    ]);
    const who = new Map(people.map((p) => [p.id, p]));
    const signals = await this.warning.signals(students.map((s) => ({ studentId: s.id })), term);
    const classAverage = (() => {
      const xs = students.map((s) => s.average).filter((x): x is number => x !== null);
      return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null;
    })();
    const subjectNames = new Map(r.subjects.map((s) => [s.code, s.name]));

    const lines = students.map((s) => {
      const p = who.get(s.id)!;
      const sig = signals.get(s.id);
      const subjects = Object.entries(s.totals)
        .filter(([, t]) => t !== null)
        .map(([code, t]) => `${subjectNames.get(code) ?? code} ${t}`)
        .join(', ');
      const parts = [
        `${p.sex === 'F' ? 'girl (she/her)' : 'boy (he/him)'}`,
        `average ${s.average ?? 'n/a'}`,
        sig?.previousAverage != null ? `last term ${sig.previousAverage}` : null,
        sig?.attendanceRate != null && sig.marks >= 10 ? `attendance ${sig.attendanceRate}%` : null,
        `subjects: ${subjects}`,
      ];
      return parts.filter(Boolean).join('; ');
    });

    const tone = dto.tone === 'formal' ? 'formal and concise' : 'warm, encouraging and honest';
    const role = dto.kind === 'principal' ? "the principal's remark (one sentence, more general, about overall performance and conduct of study)" : "the class teacher's remark (one or two sentences, specific: name a strength and one area to work on)";
    const drafts = new Map<string, string>();
    let tokens = 0;
    for (let start = 0; start < lines.length; start += BATCH) {
      // Each request numbers its pupils from P1, so the model's references are always local to the request.
      const chunk = lines.slice(start, start + BATCH).map((l, j) => `P${j + 1}: ${l}`);
      const { message, usage } = await this.llm.chat({
        feature: 'remarks',
        userId: actor.id,
        json: true,
        temperature: 0.6,
        maxTokens: 220 * chunk.length + 200,
        messages: [
          {
            role: 'system',
            content: [
              `You write ${role} for Nigerian primary and secondary school report cards, in British English, ${tone}.`,
              `The class average is ${classAverage ?? 'not available'} and the pass mark is ${PASS_MARK} out of 100.`,
              'Write "{NAME}" wherever the pupil\'s first name goes, and use the pronouns given. Never invent facts, names or numbers beyond what is given. Do not quote averages or attendance as numbers unless they make the remark clearer. Be kind about weak results and give one practical next step. No more than 280 characters each.',
              'Reply with only a JSON object: {"remarks": [{"ref": "P1", "text": "..."}, ...]} with one entry for every pupil given.',
            ].join('\n'),
          },
          { role: 'user', content: chunk.join('\n') },
        ],
      });
      tokens += usage.promptTokens + usage.completionTokens;
      const parsed = parseJsonReply<{ remarks?: { ref?: string; text?: string }[] }>(message.content);
      for (const x of parsed?.remarks ?? []) {
        const local = Number(String(x.ref ?? '').replace(/\D/g, '')) - 1;
        if (!(local >= 0 && local < chunk.length) || typeof x.text !== 'string') continue;
        const s = students[start + local];
        drafts.set(s.id, x.text);
      }
    }

    const out = students
      .map((s) => {
        const raw = drafts.get(s.id);
        if (!raw) return null;
        const first = who.get(s.id)!.firstName;
        let text = raw.replace(/\{\s*NAME\s*\}/gi, first).replace(/\s+/g, ' ').replace(/^["“]|["”]$/g, '').trim();
        if (text.length > MAX_LENGTH) text = text.slice(0, MAX_LENGTH - 1).replace(/\s+\S*$/, '') + '…';
        return { studentId: s.id, text };
      })
      .filter((x): x is { studentId: string; text: string } => !!x);

    await this.audit.record({ actorId: actor.id, action: 'ai.remarks.drafted', targetType: 'class', targetId: dto.classId, schoolId: r.class.school.id, meta: { class: r.class.name, kind: dto.kind, drafted: out.length, tokens }, ip });
    return { kind: dto.kind, drafts: out, missing: students.length - out.length };
  }
}
