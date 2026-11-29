/**
 * Fills a LOCAL database with realistic, entirely fictional demo data: 6 schools in 4 LGAs, 216 pupils, 19 staff,
 * a Nigerian school calendar around today (the current term plus the two before it, released), attendance, and an
 * account for every role.
 *
 *   DEMO_DATA=yes npx ts-node --transpile-only -P tsconfig.json scripts/demo-data.ts
 *
 * It ERASES everything in the database first, so it refuses to run unless DATABASE_URL points at this computer
 * (localhost) and DEMO_DATA=yes is set. Never run it against the pilot or production database.
 *
 * Every demo account's password is steady-maple-road-26. Ministry accounts ask you to set up two-step sign-in with
 * an authenticator app the first time.
 */
import { ClassLevel, PrismaClient, Role } from '@prisma/client';
import { hashPassword } from '../src/common/password';

const url = process.env.DATABASE_URL ?? '';
if (process.env.DEMO_DATA !== 'yes' || !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) {
  console.error('Refusing to run: this erases the database. Set DEMO_DATA=yes and point DATABASE_URL at localhost.');
  process.exit(1);
}

const prisma = new PrismaClient();
const day = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - n));
let seed = 11;
const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
const F = ['Adeola', 'Bukola', 'Damilola', 'Funmilayo', 'Ifeoluwa', 'Kemi', 'Morenike', 'Omolara', 'Temitope', 'Yetunde', 'Aisha', 'Halima', 'Mercy', 'Grace'];
const M = ['Ayodele', 'Babatunde', 'Femi', 'Gbenga', 'Kunle', 'Olumide', 'Segun', 'Tunde', 'Wale', 'Yusuf', 'Ibrahim', 'Chidi', 'Emeka', 'Samuel'];
const S = ['Adeyemi', 'Ogunleye', 'Afolabi', 'Oyelaran', 'Adebayo', 'Akinola', 'Oladipo', 'Olawale', 'Ajayi', 'Babalola', 'Ogundele', 'Oyewole', 'Adewale', 'Fashola'];

async function main() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  const hash = await hashPassword('steady-maple-road-26');
  const live = { passwordHash: hash, mustChangePassword: false, passwordChangedAt: new Date() };
  const user = (fullName: string, email: string, role: Role, extra: object = {}) => prisma.user.create({ data: { fullName, email, role, ...live, ...extra } });

  await user('Dr Adebola Ogunwale', 'admin@demo.ng', Role.MINISTRY_ADMIN);
  await user('Mr Kehinde Lawal', 'officer@demo.ng', Role.MINISTRY_OFFICER);
  await user('Mrs Folake Adewale', 'lga@demo.ng', Role.LGA_OFFICER, { lga: 'Osogbo' });
  await user('Mr Tayo Ibikunle', 'inspector@demo.ng', Role.INSPECTOR);

  // A Nigerian school calendar around today: sessions run September to July in three terms. The term under way is the
  // current one; the two before it have released results, so trends and early warning have something to compare.
  const now = new Date();
  const D = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
  const startYear = now.getUTCMonth() >= 8 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const comps = [{ key: 'CA1', label: 'CA 1', max: 20 }, { key: 'CA2', label: 'CA 2', max: 20 }, { key: 'EXAM', label: 'Exam', max: 60 }];
  const calendar = [startYear - 1, startYear].flatMap((y) => [
    { y, number: 1, start: D(y, 8, 14), end: D(y, 11, 18) },
    { y, number: 2, start: D(y + 1, 0, 11), end: D(y + 1, 3, 9) },
    { y, number: 3, start: D(y + 1, 3, 27), end: D(y + 1, 6, 24) },
  ]);
  const ci = calendar.reduce((best, t, i) => (t.start <= now ? i : best), 0);
  const plan = [calendar[ci - 2], calendar[ci - 1], calendar[ci]];
  const sessions = new Map<number, string>();
  for (const y of new Set(plan.map((t) => t.y))) {
    const s = await prisma.academicSession.create({ data: { name: `${y}/${y + 1}`, startDate: D(y, 8, 14), endDate: D(y + 1, 6, 24), isCurrent: y === plan[2].y } });
    sessions.set(y, s.id);
  }
  const terms = [];
  for (const [i, t] of plan.entries()) {
    const sessionId = sessions.get(t.y)!;
    terms.push({ ...t, sessionId, row: await prisma.term.create({ data: { sessionId, number: t.number, startDate: t.start, endDate: t.end, components: comps, isCurrent: i === 2, resultsDueOn: i === 2 ? new Date(t.end.getTime() + 7 * 864e5) : null } }) });
  }
  const curSessionId = terms[2].sessionId;
  const yy = String(plan[0].y).slice(-2);
  // The class each pupil was in a session earlier (a demo simplification: in the same school).
  const PREV: Record<string, ClassLevel> = { PRIMARY_4: 'PRIMARY_3', PRIMARY_5: 'PRIMARY_4', JSS_1: 'PRIMARY_6', JSS_2: 'JSS_1', JSS_3: 'JSS_2', SSS_1: 'JSS_3', SSS_2: 'SSS_1' };
  const subjectsFor = (lv: string) => (lv.startsWith('PRIMARY') ? ['ENG', 'MTH', 'BST', 'NVE'] : lv.startsWith('JSS') ? ['ENG', 'MTH', 'BSC', 'CIV'] : ['ENG', 'MTH', 'PHY', 'CIV']);
  const days = (dt: Date) => Math.round((now.getTime() - dt.getTime()) / 864e5);

  const schools = [
    { name: 'Osogbo Grammar School', lga: 'Osogbo', lat: 7.771, lng: 4.556, level: 'JUNIOR_AND_SENIOR', own: 'PUBLIC', classes: ['JSS_1', 'JSS_2', 'SSS_1'], key: 'main', str: 6 },
    { name: 'Baptist High School', lga: 'Osogbo', lat: 7.782, lng: 4.571, level: 'JUNIOR_AND_SENIOR', own: 'PUBLIC', classes: ['JSS_1', 'SSS_1'], key: 'baptist', str: -3 },
    { name: 'Ataoja Primary School', lga: 'Osogbo', lat: 7.765, lng: 4.545, level: 'PRIMARY', own: 'PUBLIC', classes: ['PRIMARY_4', 'PRIMARY_5'], key: 'primary', str: 0 },
    { name: 'Iwo Grammar School', lga: 'Iwo', lat: 7.63, lng: 4.18, level: 'JUNIOR_AND_SENIOR', own: 'PUBLIC', classes: ['JSS_1', 'SSS_1'], key: 'iwo', str: -10 },
    { name: 'Ilesa Grammar School', lga: 'Ilesa East', lat: 7.627, lng: 4.742, level: 'JUNIOR_AND_SENIOR', own: 'PUBLIC', classes: ['JSS_1', 'SSS_1'], key: 'ilesa', str: 3 },
    { name: 'Bright Future Academy', lga: 'Ede North', lat: 7.739, lng: 4.437, level: 'PRIMARY', own: 'PRIVATE', classes: ['PRIMARY_4'], key: 'private', str: 9 },
  ] as const;
  let ln = 0;
  let sn = 0;
  for (const [si, d] of schools.entries()) {
    const school = await prisma.school.create({
      data: {
        code: `OS/${d.lga.slice(0, 3).toUpperCase()}/${d.own === 'PRIVATE' ? 'PRV' : 'COM'}/${String(si + 1).padStart(4, '0')}`, name: d.name, lga: d.lga, level: d.level, ownership: d.own,
        latitude: d.lat, longitude: d.lng, classrooms: 14 + si, town: d.lga.split(' ')[0], address: `${10 + si} School Road, ${d.lga}`, yearEstablished: 1950 + si * 9,
        expectedEnrolment: 600, facilities: ['LIBRARY', 'WATER'], resultsSms: true, absenceSms: true,
      },
    });
    const main = d.key === 'main';
    const admin = await user(main ? 'Mrs Abosede Akande' : `Principal of ${d.name}`, main ? 'head@demo.ng' : `head.${d.key}@demo.ng`, Role.SCHOOL_ADMIN, { schoolId: school.id });
    const teacher = await user(main ? 'Mrs Bisi Adeyemi' : `Teacher at ${d.name}`, main ? 'teacher@demo.ng' : `teacher.${d.key}@demo.ng`, Role.TEACHER, { schoolId: school.id });
    const parent = main ? await user('Mr Olusegun Fashola', 'parent@demo.ng', Role.PARENT, { schoolId: school.id, phone: '+2348031234567' }) : null;
    for (const [ci, level] of d.classes.entries()) {
      // One class arm per session: this session's class, and (if the plan reaches back) the class they were in last session.
      const arms = new Map<string, { id: string; level: string; subjects: Map<string, string> }>();
      for (const sessionId of sessions.values()) {
        const lv = sessionId === curSessionId ? (level as ClassLevel) : PREV[level] ?? (level as ClassLevel);
        const arm = await prisma.classArm.create({ data: { schoolId: school.id, sessionId, level: lv, arm: 'A', classTeacherId: sessionId === curSessionId && (ci === 1 || d.classes.length === 1) ? teacher.id : null } });
        const subjects = new Map<string, string>();
        for (const code of subjectsFor(lv)) subjects.set(code, (await prisma.classSubject.create({ data: { classArmId: arm.id, subjectCode: code, teacherId: teacher.id } })).id);
        arms.set(sessionId, { id: arm.id, level: lv, subjects });
      }
      const cls = arms.get(curSessionId)!;
      const kids = [];
      for (let k = 0; k < 18; k++) {
        const female = k % 2 === 0;
        const s = await prisma.student.create({
          data: {
            // Names are unique within a class so pupils are easy to tell apart.
            learnerId: `OSN-${yy}-${String(++ln).padStart(6, '0')}`, surname: S[(k * 5 + si * 3 + ci) % 14], firstName: (female ? F : M)[(Math.floor(k / 2) + si + ci * 3) % 14], sex: female ? 'F' : 'M',
            dateOfBirth: day(365 * (level.startsWith('PRIMARY') ? 9 : level.startsWith('JSS') ? 12 : 15) + k * 11), currentSchoolId: school.id, stateOfOrigin: 'Osun', homeAddress: `${k + 3} Market Street, ${d.lga}`,
          },
        });
        await prisma.enrolment.create({ data: { studentId: s.id, schoolId: school.id, admissionNumber: `${d.key.toUpperCase().slice(0, 3)}/${ln}`, admittedOn: D(plan[0].y, 8, 14) } });
        for (const [sessionId, arm] of arms) await prisma.classPlacement.create({ data: { studentId: s.id, classArmId: arm.id, sessionId } });
        if (parent && ci === 1 && k < 2) await prisma.studentGuardian.create({ data: { studentId: s.id, parentId: parent.id, relationship: 'Father' } });
        kids.push(s);
      }
      // The two earlier terms are approved and released. This term most sheets are in; Osogbo Grammar's JSS 2A is left
      // empty for you to try score entry as the teacher.
      for (const [ti, term] of terms.entries()) {
        if (ti === 2 && main && level === 'JSS_2') continue;
        const arm = arms.get(term.sessionId)!;
        const status = ti < 2 ? 'APPROVED' : si % 2 ? 'SUBMITTED' : 'APPROVED';
        const doneAt = ti < 2 ? new Date(term.end.getTime() - 3 * 864e5) : day(3);
        for (const [code, classSubjectId] of arm.subjects) {
          const sh = await prisma.scoreSheet.create({
            data: { classSubjectId, termId: term.row.id, status, submittedById: teacher.id, submittedAt: doneAt, decidedById: status === 'APPROVED' ? admin.id : null, decidedAt: status === 'APPROVED' ? new Date(doneAt.getTime() + 864e5) : null },
          });
          for (const s of kids) {
            const total = Math.max(12, Math.min(96, 54 + d.str + (code === 'MTH' ? -5 : code === 'PHY' ? -9 : 0) + Math.round((rand() - 0.5) * 36) - (ti === 2 && d.key === 'iwo' ? 8 : 0)));
            const c1 = Math.round(total * 0.2);
            const c2 = Math.round(total * 0.2);
            await prisma.score.create({ data: { sheetId: sh.id, studentId: s.id, marks: { CA1: c1, CA2: c2, EXAM: total - c1 - c2 }, total, updatedAt: doneAt } });
          }
        }
        if (ti < 2) await prisma.classResult.create({ data: { classArmId: arm.id, termId: term.row.id, releasedById: admin.id, releasedAt: new Date(doneAt.getTime() + 2 * 864e5) } });
      }
      for (let dd = Math.min(25, days(terms[2].start)); dd >= 1; dd--) {
        const dt = day(dd);
        if ([0, 6].includes(dt.getUTCDay())) continue;
        const reg = await prisma.attendanceRegister.create({ data: { classArmId: cls.id, date: dt, takenById: teacher.id } });
        await prisma.attendanceMark.createMany({
          data: kids.map((s, k) => ({
            registerId: reg.id, studentId: s.id,
            status: (main && ci === 1 && k === 5 && dd <= 7) || rand() < (d.key === 'iwo' ? 0.15 : 0.05) ? 'ABSENT' : rand() < 0.04 ? 'LATE' : 'PRESENT',
          })),
        });
      }
    }
    // Staff, each posted to the school so pupils-per-teacher figures work.
    const mk = async (subjects: string[], userId?: string, first?: string, sur?: string) => {
      const st = await prisma.staff.create({
        data: {
          staffNumber: `OSN-ST-${String(++sn).padStart(6, '0')}`, surname: sur ?? S[sn % 14], firstName: first ?? (sn % 2 ? F : M)[sn % 14], sex: sn % 2 ? 'F' : 'M', category: 'TEACHING',
          subjects, currentSchoolId: school.id, userId, trcnNumber: sn % 3 ? `TRCN/${100000 + sn}` : null, gradeLevel: 8 + (sn % 6), firstAppointment: day(3000 + sn * 50),
        },
      });
      await prisma.posting.create({ data: { staffId: st.id, schoolId: school.id, startDate: day(700), reason: 'Demo data' } });
      return st;
    };
    const tstaff = await mk(['ENG', 'MTH'], teacher.id, main ? 'Bisi' : undefined, main ? 'Adeyemi' : undefined);
    await prisma.qualification.create({ data: { staffId: tstaff.id, kind: 'B.Ed', course: 'Mathematics Education', institution: 'Obafemi Awolowo University', year: 2011 } });
    await prisma.training.create({ data: { staffId: tstaff.id, title: 'Digital assessment workshop', provider: 'Osun SUBEB', startDate: day(90), hours: 16 } });
    for (let i = 0; i < (main ? 4 : d.key === 'iwo' ? 1 : 2); i++) await mk(i === 0 ? ['MTH'] : i === 1 ? ['ENG', 'CIV'] : ['BSC', 'PHY']);
  }
  // Keep the number counters ahead of the demo numbers.
  await prisma.counter.createMany({ data: [{ key: 'staff', value: sn }, { key: `learner:${yy}`, value: ln }] });
  await prisma.populationEstimate.createMany({
    data: (['PRIMARY', 'JSS', 'SSS'] as const).map((stage, i) => ({ lga: 'Osogbo', year: new Date().getUTCFullYear(), stage, male: [21000, 9800, 9100][i], female: [20500, 9600, 9000][i], source: 'Demo figures' })),
  });
  console.log(`Demo data ready: ${schools.length} schools, ${ln} pupils, ${sn} staff. Every account's password is steady-maple-road-26.`);
}
main().finally(() => prisma.$disconnect());
