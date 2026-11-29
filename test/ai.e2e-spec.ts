import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient, Role } from '@prisma/client';
import request from 'supertest';
import { completeTwoStep } from './helpers/two-step';
import { AppModule } from '../src/app.module';
import { shapeAnswer } from '../src/ai/ask.service';
import { planMoves } from '../src/ai/deployment';
import { nextInLine, pupilRisk, schoolOutlook } from '../src/ai/early-warning';
import { checkSheet } from '../src/ai/integrity';
import { hashPassword } from '../src/common/password';
import { setupApp } from '../src/setup-app';

// ---------- The pure parts ----------

describe('AI building blocks', () => {
  it('scores pupil risk from attendance and results, with reasons', () => {
    const fine = pupilRisk({ attendanceRate: 96, marks: 40, recentRate: 100, absenceStreak: 0, latestAverage: 68, previousAverage: 65, failing: 0, subjects: 9 });
    expect(fine.level).toBe('LOW');
    const worrying = pupilRisk({ attendanceRate: 70, marks: 40, recentRate: 60, absenceStreak: 6, latestAverage: 38, previousAverage: 55, failing: 6, subjects: 9 });
    expect(worrying.level).toBe('HIGH');
    expect(worrying.reasons).toEqual(expect.arrayContaining(['Absent 6 school days in a row', 'Average fell 17 points since last term', 'Failing 6 of 9 subjects']));
    expect(pupilRisk({ attendanceRate: null, marks: 0, recentRate: null, absenceStreak: 0, latestAverage: null, previousAverage: null, failing: 0, subjects: 0 }).insufficient).toBe(true);
  });

  it('projects school pass rates and flags falling schools', () => {
    expect(nextInLine([70, 65, 60])).toBe(55);
    expect(nextInLine([50])).toBeNull();
    const o = schoolOutlook({ passRates: [72, 61, 52], recentAttendance: 78, earlierAttendance: 88, highRiskPupils: 12, pupils: 80 });
    expect(o.level).toBe('HIGH');
    expect(o.projectedPassRate).toBeLessThan(50);
  });

  it('finds suspicious patterns on a score sheet', () => {
    const comps = [{ key: 'CA', label: 'CA', max: 40 }, { key: 'EXAM', label: 'Exam', max: 60 }];
    const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
    const at = new Date('2026-03-01T10:00:00Z');
    const scores = ids.map((id, i) => ({ studentId: id, marks: { CA: i < 7 ? 30 : 20 + i, EXAM: i < 7 ? 40 : 30 + i }, total: i < 7 ? 70 : 50 + 2 * i, updatedAt: at }));
    scores[11] = { ...scores[11], marks: { CA: 40, EXAM: 2 }, total: 42 };
    const f = checkSheet({ components: comps, scores, roll: [...ids, 'missing'], submittedAt: new Date('2026-02-28T10:00:00Z'), previous: new Map([['s0', 30]]), otherSheets: [{ subject: 'English', totals: new Map(scores.map((s) => [s.studentId, s.total!])) }] });
    const codes = f.map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(['SAME_TOTAL', 'MISSING', 'CA_EXAM_GAP', 'BIG_CHANGE', 'COPIED_SHEET', 'CHANGED_AFTER_SUBMIT']));
    expect(f[0].severity).toBe('high');
  });

  it('plans teacher moves that close shortages without opening new ones', () => {
    const schools = new Map([
      ['A', { id: 'A', name: 'A', lga: 'Osogbo', latitude: 7.77, longitude: 4.56 }],
      ['B', { id: 'B', name: 'B', lga: 'Osogbo', latitude: 7.78, longitude: 4.57 }],
      ['C', { id: 'C', name: 'C', lga: 'Iwo', latitude: 7.63, longitude: 4.18 }],
    ]);
    const rows = [
      { schoolId: 'A', code: 'MTH', pupils: 30, needed: 1, teachers: 3 },
      { schoolId: 'A', code: 'PHY', pupils: 30, needed: 1, teachers: 1 },
      { schoolId: 'B', code: 'MTH', pupils: 60, needed: 2, teachers: 1 },
      { schoolId: 'C', code: 'MTH', pupils: 30, needed: 1, teachers: 0 },
    ];
    const teachers = [
      { id: 't1', name: 'One', staffNumber: '1', schoolId: 'A', subjects: ['MTH'] },
      { id: 't2', name: 'Two', staffNumber: '2', schoolId: 'A', subjects: ['MTH', 'PHY'] },
      { id: 't3', name: 'Three', staffNumber: '3', schoolId: 'A', subjects: ['MTH'] },
    ];
    const p = planMoves(rows, schools, teachers, { withinLga: false, maxKm: 100 });
    expect(p.shortfallBefore).toBe(2);
    expect(p.shortfallAfter).toBe(0);
    expect(p.moves.map((m) => m.staffId)).not.toContain('t2'); // the only Physics teacher stays
    expect(p.moves.find((m) => m.toSchoolId === 'B')?.sameLga).toBe(true);
    const local = planMoves(rows, schools, teachers, { withinLga: true, maxKm: 100 });
    expect(local.moves.every((m) => m.toSchoolId !== 'C')).toBe(true);
  });

  it('keeps whatever the model sends back safe and bounded', () => {
    expect(shapeAnswer('not json at all', []).answer).toBe('not json at all');
    const a = shapeAnswer('```json\n{"answer":"Hi","table":{"columns":["A"],"rows":[["x",1]]},"chart":{"type":"pie","labels":[],"series":[]},"followUps":["a","b","c","d"]}\n```', ['X']);
    expect(a.answer).toBe('Hi');
    expect(a.table?.rows[0]).toEqual(['x']);
    expect(a.chart).toBeNull();
    expect(a.followUps).toHaveLength(3);
  });
});

// ---------- Through the API ----------

describe('AI features (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  const http = () => request(app.getHttpServer());
  const as = (token: string) => ({
    get: (url: string) => http().get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => http().post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });
  async function activate(identifier: string) {
    const first = await http().post('/auth/login').send({ identifier, password: 'Temp1234x' }).expect(200);
    const r = await http().post('/auth/change-password').set('Authorization', `Bearer ${first.body.accessToken}`).send({ currentPassword: 'Temp1234x', newPassword: 'steady-maple-road-26' }).expect(200);
    return as(await completeTwoStep(http, r));
  }
  const d = (s: string) => new Date(s + 'T00:00:00Z');
  const daysAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - n));

  let ministry: ReturnType<typeof as>;
  let lgaOfficer: ReturnType<typeof as>;
  let schoolAdmin: ReturnType<typeof as>;
  let teacher: ReturnType<typeof as>;
  let classId: string;
  let mthSheet: string;
  let absentee: string;
  const pupilNames: string[] = [];
  const learnerIds: string[] = [];

  // Stand-in for OpenRouter: records what was sent and answers from a script.
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  let replies: ((body: Record<string, unknown>) => unknown)[] = [];
  const realFetch = global.fetch;

  beforeAll(async () => {
    process.env.COOKIE_SECURE = 'false';
    process.env.LOGIN_RATE_LIMIT = '1000';
    delete process.env.OPENROUTER_API_KEY;
    prisma = new PrismaClient();
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);

    jest.spyOn(global, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('openrouter')) return realFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}'));
      sent.push({ url, body });
      const next = replies.shift();
      const payload = next ? next(body) : { choices: [{ message: { content: '{"answer":"No script."}' } }] };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const hash = await hashPassword('Temp1234x');
    await prisma.user.create({ data: { fullName: 'Ministry Admin', email: 'admin@moe.test', role: Role.MINISTRY_ADMIN, passwordHash: hash } });
    const osogbo = await prisma.school.create({ data: { code: 'OS/OSG/COM/0001', name: 'Osogbo Grammar', lga: 'Osogbo', level: 'JUNIOR_AND_SENIOR', ownership: 'PUBLIC', latitude: 7.77, longitude: 4.56 } });
    const baptist = await prisma.school.create({ data: { code: 'OS/OSG/COM/0002', name: 'Baptist High', lga: 'Osogbo', level: 'JUNIOR_AND_SENIOR', ownership: 'PUBLIC', latitude: 7.78, longitude: 4.57 } });
    const iwo = await prisma.school.create({ data: { code: 'OS/IWO/COM/0001', name: 'Iwo High', lga: 'Iwo', level: 'JUNIOR_AND_SENIOR', ownership: 'PUBLIC', latitude: 7.63, longitude: 4.18 } });
    await prisma.user.create({ data: { fullName: 'LGA Officer', email: 'lga@moe.test', role: Role.LGA_OFFICER, lga: 'Osogbo', passwordHash: hash } });
    await prisma.user.create({ data: { fullName: 'Principal', email: 'head@school.test', role: Role.SCHOOL_ADMIN, schoolId: osogbo.id, passwordHash: hash } });
    const t = await prisma.user.create({ data: { fullName: 'Mrs Adeyemi', email: 'teacher@school.test', role: Role.TEACHER, schoolId: osogbo.id, passwordHash: hash } });

    const session = await prisma.academicSession.create({ data: { name: '2025/2026', startDate: daysAgo(200), endDate: daysAgo(-120), isCurrent: true } });
    const comps = [{ key: 'CA', label: 'CA', max: 40 }, { key: 'EXAM', label: 'Exam', max: 60 }];
    const term1 = await prisma.term.create({ data: { sessionId: session.id, number: 1, startDate: daysAgo(200), endDate: daysAgo(110), components: comps } });
    const term2 = await prisma.term.create({ data: { sessionId: session.id, number: 2, startDate: daysAgo(60), endDate: daysAgo(-30), components: comps, isCurrent: true } });

    const cls = await prisma.classArm.create({ data: { schoolId: osogbo.id, sessionId: session.id, level: 'JSS_1', arm: 'A', classTeacherId: t.id } });
    classId = cls.id;
    const names = ['Adebayo', 'Bisi', 'Chidi', 'Dayo', 'Emeka', 'Funke', 'Gbenga', 'Halima', 'Ife', 'Jide', 'Kemi', 'Lola'];
    const students = [];
    for (const [i, first] of names.entries()) {
      const surname = `Surnamex${i}`;
      const s = await prisma.student.create({ data: { learnerId: `OSN-25-${String(i + 1).padStart(6, '0')}`, surname, firstName: first, sex: i % 2 ? 'M' : 'F', dateOfBirth: d('2013-01-01'), currentSchoolId: osogbo.id } });
      await prisma.classPlacement.create({ data: { studentId: s.id, classArmId: cls.id, sessionId: session.id } });
      await prisma.enrolment.create({ data: { studentId: s.id, schoolId: osogbo.id, admissionNumber: `ADM/${i + 1}`, admittedOn: daysAgo(300) } });
      students.push(s);
      pupilNames.push(surname);
      learnerIds.push(s.learnerId);
    }
    absentee = students[0].id;

    // Term 1: released results, everyone fine. Term 2: Mathematics submitted with copied totals; English identical.
    const mth = await prisma.classSubject.create({ data: { classArmId: cls.id, subjectCode: 'MTH', teacherId: t.id } });
    const eng = await prisma.classSubject.create({ data: { classArmId: cls.id, subjectCode: 'ENG', teacherId: t.id } });
    for (const cs of [mth, eng]) {
      const sh = await prisma.scoreSheet.create({ data: { classSubjectId: cs.id, termId: term1.id, status: 'APPROVED' } });
      for (const [i, s] of students.entries()) await prisma.score.create({ data: { sheetId: sh.id, studentId: s.id, marks: { CA: 28, EXAM: 30 + i }, total: 58 + i } });
    }
    await prisma.classResult.create({ data: { classArmId: cls.id, termId: term1.id, releasedById: t.id } });
    for (const cs of [mth, eng]) {
      const sh = await prisma.scoreSheet.create({ data: { classSubjectId: cs.id, termId: term2.id, status: 'SUBMITTED', submittedById: t.id, submittedAt: new Date() } });
      if (cs === mth) mthSheet = sh.id;
      for (const [i, s] of students.entries()) {
        const total = i === 0 ? 20 : i < 8 ? 65 : 60 + i;
        await prisma.score.create({ data: { sheetId: sh.id, studentId: s.id, marks: { CA: i === 0 ? 10 : 25, EXAM: total - (i === 0 ? 10 : 25) }, total } });
      }
    }

    // Attendance over the last 20 school days: the first pupil has missed the last six.
    for (let k = 20; k >= 1; k--) {
      const reg = await prisma.attendanceRegister.create({ data: { classArmId: cls.id, date: daysAgo(k), takenById: t.id } });
      await prisma.attendanceMark.createMany({ data: students.map((s, i) => ({ registerId: reg.id, studentId: s.id, status: i === 0 && k <= 6 ? 'ABSENT' : 'PRESENT' })) });
    }

    // Staff: three Mathematics teachers at Osogbo Grammar (needs one), none at Baptist High or Iwo High (each needs one).
    for (const [schoolId, level] of [[baptist.id, 'JSS_1'], [iwo.id, 'JSS_1']] as const) {
      const c = await prisma.classArm.create({ data: { schoolId, sessionId: session.id, level, arm: 'A' } });
      await prisma.classSubject.create({ data: { classArmId: c.id, subjectCode: 'MTH' } });
      for (let i = 0; i < 5; i++) {
        const s = await prisma.student.create({ data: { learnerId: `OSN-25-9${schoolId.slice(0, 4)}${i}`, surname: 'Other', firstName: `P${i}`, sex: 'F', dateOfBirth: d('2013-01-01'), currentSchoolId: schoolId } });
        await prisma.classPlacement.create({ data: { studentId: s.id, classArmId: c.id, sessionId: session.id } });
      }
    }
    for (let i = 0; i < 3; i++) await prisma.staff.create({ data: { staffNumber: `OSN-ST-00000${i}`, surname: `Teacher${i}`, firstName: 'Maths', sex: 'F', category: 'TEACHING', subjects: ['MTH'], currentSchoolId: osogbo.id } });

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    setupApp(app);
    await app.init();
    ministry = await activate('admin@moe.test');
    lgaOfficer = await activate('lga@moe.test');
    schoolAdmin = await activate('head@school.test');
    teacher = await activate('teacher@school.test');
  });

  afterAll(async () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_ZDR;
    jest.restoreAllMocks();
    await app.close();
    await prisma.$disconnect();
  });

  it('reports AI as off without a key, and refuses model features clearly', async () => {
    const s = await ministry.get('/ai/status').expect(200);
    expect(s.body.enabled).toBe(false);
    const r = await ministry.post('/ai/ask', { question: 'How many schools are there?' }).expect(503);
    expect(r.body.code).toBe('AI_OFF');
  });

  it('flags the pupil who has stopped coming, for the class teacher and the school', async () => {
    const r = await teacher.get('/ai/early-warning/pupils').expect(200);
    expect(r.body.model).toBe('rules-v1');
    const top = r.body.pupils[0];
    expect(top.studentId).toBe(absentee);
    expect(top.level).toBe('HIGH');
    expect(top.reasons.join(' ')).toMatch(/Absent 6 school days in a row/);
    const s = await schoolAdmin.get('/ai/early-warning/pupils').expect(200);
    expect(s.body.counts.HIGH).toBeGreaterThanOrEqual(1);
    await lgaOfficer.get('/ai/early-warning/schools').expect(200);
    await teacher.get('/ai/early-warning/schools').expect(403);
  });

  it('warns the school about the copied Mathematics sheet before approval', async () => {
    const r = await schoolAdmin.get(`/ai/integrity/sheets/${mthSheet}`).expect(200);
    const codes = r.body.findings.map((f: { code: string }) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['SAME_TOTAL', 'COPIED_SHEET']));
    expect(r.body.summary.high).toBeGreaterThanOrEqual(2);
    const pending = await schoolAdmin.get('/ai/integrity/pending').expect(200);
    expect(pending.body.sheets.length).toBe(2);
    const cls = await teacher.get(`/ai/integrity/class?classId=${classId}`).expect(200);
    expect(cls.body.sheets.length).toBe(2);
    // Not released yet, so the LGA cannot see it.
    await lgaOfficer.get(`/ai/integrity/sheets/${mthSheet}`).expect(404);
  });

  it('suggests Mathematics postings, kept inside the LGA for an LGA officer', async () => {
    const all = await ministry.get('/ai/deployment?subject=MTH').expect(200);
    expect(all.body.summary.shortfallBefore).toBe(2);
    expect(all.body.summary.shortfallAfter).toBe(0);
    expect(all.body.moves.map((m: { to: { name: string } }) => m.to.name).sort()).toEqual(['Baptist High', 'Iwo High']);
    const local = await lgaOfficer.get('/ai/deployment?subject=MTH').expect(200);
    expect(local.body.moves).toHaveLength(1);
    expect(local.body.moves[0].to.name).toBe('Baptist High');
    await teacher.get('/ai/deployment').expect(403);
  });

  describe('with an OpenRouter key', () => {
    beforeAll(() => {
      process.env.OPENROUTER_API_KEY = 'sk-or-test';
      process.env.OPENROUTER_ZDR = 'on';
    });

    it('answers a question by calling the indicators tool, as the signed-in officer', async () => {
      sent.length = 0;
      replies = [
        () => ({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_indicators', arguments: '{}' } }] } }], usage: { prompt_tokens: 900, completion_tokens: 20, cost: 0.0002 } }),
        (body) => {
          const tool = (body.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
          const data = JSON.parse(tool.content);
          return { choices: [{ message: { content: JSON.stringify({ answer: `Osogbo has ${data.totals.students} students.`, table: null, chart: { type: 'bar', title: 'Students', unit: '', labels: ['Osogbo'], series: [{ name: 'Students', values: [data.totals.students] }] }, followUps: ['How is attendance?'] }) } }], usage: { prompt_tokens: 1500, completion_tokens: 80, cost: 0.0004 } };
        },
      ];
      const r = await lgaOfficer.post('/ai/ask', { question: 'How many students are in my LGA?' }).expect(200);
      expect(r.body.answer).toBe('Osogbo has 17 students.');
      expect(r.body.chart.series[0].values).toEqual([17]);
      expect(r.body.sources).toEqual(['Education indicators']);
      // Sent to the right place, privately, with the default DeepSeek model.
      expect(sent[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(sent[0].body.model).toBe('deepseek/deepseek-v4.1-flash');
      expect(sent[0].body.provider).toEqual({ data_collection: 'deny', zdr: true });
      expect((sent[0].body.tools as unknown[]).length).toBeGreaterThan(5);
      // The tool ran as the LGA officer: only Osogbo's schools.
      const tool = JSON.parse((sent[1].body.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!.content);
      expect(tool.scope).toBe('Osogbo LGA');
      expect(tool.breakdown.map((b: { name: string }) => b.name).sort()).toEqual(['Baptist High', 'Osogbo Grammar']);
      const usage = await prisma.aiUsage.findMany();
      expect(usage).toHaveLength(2);
      expect(await prisma.auditLog.count({ where: { action: 'ai.asked' } })).toBe(1);
    });

    it('keeps an LGA officer out of other LGAs even if the model asks', async () => {
      replies = [
        () => ({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_indicators', arguments: '{"lga":"Iwo"}' } }] } }] }),
        (body) => {
          const tool = (body.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
          return { choices: [{ message: { content: JSON.stringify({ answer: tool.content.includes('Iwo High') ? 'LEAKED' : 'Only Osogbo.' }) } }] };
        },
      ];
      const r = await lgaOfficer.post('/ai/ask', { question: 'Show me Iwo' }).expect(200);
      expect(r.body.answer).toBe('Only Osogbo.');
    });

    it('drafts report-card remarks without sending names or learner IDs', async () => {
      sent.length = 0;
      replies = [
        (body) => {
          const lines = String((body.messages as { content: string }[])[1].content).split('\n');
          return { choices: [{ message: { content: JSON.stringify({ remarks: lines.map((l, i) => ({ ref: `P${i + 1}`, text: '{NAME} has worked steadily this term; keep practising fractions.' })) }) } }] };
        },
      ];
      const r = await teacher.post('/ai/remarks/draft', { classId, kind: 'teacher' }).expect(200);
      expect(r.body.drafts).toHaveLength(12);
      expect(r.body.drafts[0].text).toMatch(/^(Adebayo|Bisi|Chidi|Dayo|Emeka|Funke|Gbenga|Halima|Ife|Jide|Kemi|Lola) has worked steadily/);
      const wire = JSON.stringify(sent.map((s) => s.body));
      for (const n of [...pupilNames, ...learnerIds, 'Adebayo', 'Halima', 'Osogbo Grammar']) expect(wire).not.toContain(n);
      expect(wire).toContain('{NAME}');
      // Teachers cannot draft the principal's remark.
      await teacher.post('/ai/remarks/draft', { classId, kind: 'principal' }).expect(403);
    });

    it('writes a deployment briefing from totals only', async () => {
      sent.length = 0;
      replies = [() => ({ choices: [{ message: { content: 'Two postings would close the Mathematics gap.' } }] })];
      const r = await ministry.post('/ai/deployment/brief', { subject: 'MTH' }).expect(200);
      expect(r.body.brief).toMatch(/Mathematics gap/);
      expect(JSON.stringify(sent[0].body)).not.toMatch(/Teacher0|OSN-ST/);
    });

    it('stops at the daily limit', async () => {
      const me = await prisma.user.findFirstOrThrow({ where: { email: 'lga@moe.test' } });
      await prisma.aiUsage.createMany({ data: Array.from({ length: 60 }, () => ({ userId: me.id, feature: 'ask', model: 'x' })) });
      const r = await lgaOfficer.post('/ai/ask', { question: 'Anything?' }).expect(429);
      expect(r.body.code).toBe('AI_LIMIT');
      const s = await ministry.get('/ai/status').expect(200);
      expect(s.body.enabled).toBe(true);
      expect(s.body.usage.requests).toBeGreaterThan(60);
    });
  });
});
