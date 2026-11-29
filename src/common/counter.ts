import { Prisma } from '@prisma/client';

/** Atomically increments a named counter and returns the new value. */
export async function nextValue(tx: Prisma.TransactionClient, key: string): Promise<number> {
  const row = await tx.counter.upsert({ where: { key }, create: { key, value: 1 }, update: { value: { increment: 1 } } });
  return row.value;
}

/**
 * The next value of a counter whose formatted form is not already in use. Records brought in from elsewhere (a
 * migration, a restored backup, a spreadsheet) can hold numbers the counter has not reached yet; this steps past
 * them instead of failing on the unique index.
 */
export async function nextFree(tx: Prisma.TransactionClient, key: string, format: (n: number) => string, taken: (value: string) => Promise<boolean>) {
  for (let i = 0; i < 10_000; i++) {
    const value = format(await nextValue(tx, key));
    if (!(await taken(value))) return value;
  }
  throw new Error(`Counter ${key} could not find a free value.`);
}

/** State-wide learner ID, e.g. OSN-26-000123. */
export async function nextLearnerId(tx: Prisma.TransactionClient, now = new Date()) {
  const yy = String(now.getFullYear()).slice(-2);
  return nextFree(tx, `learner:${yy}`, (n) => `OSN-${yy}-${String(n).padStart(6, '0')}`, async (v) => !!(await tx.student.findUnique({ where: { learnerId: v }, select: { id: true } })));
}

/** Admission number within a school, e.g. 2026/0042. */
export async function nextAdmissionNumber(tx: Prisma.TransactionClient, schoolId: string, now = new Date()) {
  const year = now.getFullYear();
  return nextFree(tx, `admission:${schoolId}:${year}`, (n) => `${year}/${String(n).padStart(4, '0')}`, async (v) => !!(await tx.enrolment.findFirst({ where: { schoolId, admissionNumber: v }, select: { id: true } })));
}
