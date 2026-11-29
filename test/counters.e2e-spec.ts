import { PrismaClient } from '@prisma/client';
import { nextAdmissionNumber, nextLearnerId } from '../src/common/counter';

/** Numbers handed out by counters step past values already in use (records migrated or restored from elsewhere). */
describe('Counters (e2e)', () => {
  const prisma = new PrismaClient();
  afterAll(() => prisma.$disconnect());

  it('skips learner IDs and admission numbers that already exist', async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "Enrolment", "ClassPlacement", "StudentGuardian", "Transfer", "AttendanceMark", "Score", "ReportRemark", "Student", "Counter", "School" CASCADE');
    const yy = String(new Date().getFullYear()).slice(-2);
    const year = new Date().getFullYear();
    const school = await prisma.school.create({ data: { code: 'OS/OSG/COM/0001', name: 'Test School', lga: 'Osogbo', level: 'PRIMARY', ownership: 'PUBLIC' } });
    // Records that arrived without going through the counter.
    for (const n of [1, 2]) {
      const s = await prisma.student.create({ data: { learnerId: `OSN-${yy}-${String(n).padStart(6, '0')}`, surname: 'Old', firstName: `N${n}`, sex: 'F', dateOfBirth: new Date('2015-01-01') } });
      await prisma.enrolment.create({ data: { studentId: s.id, schoolId: school.id, admissionNumber: `${year}/${String(n).padStart(4, '0')}`, admittedOn: new Date() } });
    }
    const [learner, admission] = await prisma.$transaction(async (tx) => [await nextLearnerId(tx), await nextAdmissionNumber(tx, school.id)]);
    expect(learner).toBe(`OSN-${yy}-000003`);
    expect(admission).toBe(`${year}/0003`);
  });
});
