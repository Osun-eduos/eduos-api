/**
 * Checks a score sheet for patterns that often mean a mistake or tampering, before the school approves it. These
 * are prompts to look again, not proof: each finding says what was seen and which pupils it concerns.
 */

export interface SheetComponent {
  key: string;
  label: string;
  max: number;
}
export interface SheetScore {
  studentId: string;
  marks: Record<string, number | null>;
  total: number | null;
  updatedAt: Date;
}
export interface IntegrityInput {
  components: SheetComponent[];
  scores: SheetScore[];
  /** Pupils on the class roll. */
  roll: string[];
  submittedAt: Date | null;
  /** Each pupil's total in this subject last term, where there is one. */
  previous: Map<string, number>;
  /** Totals in the class's other subjects this term, to catch a sheet copied from another. */
  otherSheets: { subject: string; totals: Map<string, number> }[];
}
export type Severity = 'high' | 'medium' | 'info';
export interface Finding {
  code: string;
  severity: Severity;
  title: string;
  detail: string;
  studentIds: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
};

export function checkSheet(input: IntegrityInput): Finding[] {
  const out: Finding[] = [];
  const entered = input.scores.filter((s) => s.total !== null && input.roll.includes(s.studentId));
  const totals = entered.map((s) => s.total!);
  const n = totals.length;

  // Pupils on the roll without a total.
  const have = new Set(entered.map((s) => s.studentId));
  const missing = input.roll.filter((id) => !have.has(id));
  if (missing.length) {
    out.push({ code: 'MISSING', severity: 'medium', title: `${missing.length} pupil${missing.length === 1 ? ' has' : 's have'} no total`, detail: 'Every pupil on the roll needs a mark in each part, or the class average and positions will be wrong.', studentIds: missing });
  }
  if (!n) return out;

  // Many pupils with exactly the same total.
  const counts = new Map<number, string[]>();
  for (const s of entered) counts.set(s.total!, [...(counts.get(s.total!) ?? []), s.studentId]);
  const [topTotal, topIds] = [...counts.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  if (topIds.length >= 5 && topIds.length / n >= 0.4) {
    out.push({ code: 'SAME_TOTAL', severity: 'high', title: `${topIds.length} of ${n} pupils have exactly ${topTotal}`, detail: 'This many identical totals is unusual. Check the marks were not copied down the column.', studentIds: topIds });
  }

  // Scores bunched together.
  if (n >= 10 && sd(totals) < 3) {
    out.push({ code: 'NARROW', severity: 'medium', title: 'Almost every pupil has the same score', detail: `Totals vary by only ${round1(sd(totals))} points on average (typical classes vary by 10 to 15).`, studentIds: [] });
  }

  // A part where many pupils got full marks.
  if (n >= 10) {
    for (const c of input.components) {
      const ids = entered.filter((s) => s.marks[c.key] === c.max).map((s) => s.studentId);
      if (ids.length / n >= 0.3) {
        out.push({ code: 'FULL_MARKS', severity: 'medium', title: `${ids.length} pupils got full marks in ${c.label}`, detail: `${Math.round((ids.length / n) * 100)}% scored ${c.max} out of ${c.max}. Check this part was marked out of ${c.max}.`, studentIds: ids });
      }
    }
  }

  // Continuous assessment and exam far apart for a pupil.
  const exam = input.components.find((c) => c.key.toUpperCase() === 'EXAM');
  const ca = input.components.filter((c) => c !== exam);
  const caMax = ca.reduce((a, c) => a + c.max, 0);
  if (exam && caMax > 0) {
    const gaps = entered.filter((s) => {
      const e = s.marks[exam.key];
      const c = ca.reduce((a, k) => a + (s.marks[k.key] ?? 0), 0);
      return e !== null && e !== undefined && Math.abs((c / caMax) * 100 - (e / exam.max) * 100) > 45;
    });
    if (gaps.length) {
      out.push({ code: 'CA_EXAM_GAP', severity: gaps.length >= 3 ? 'medium' : 'info', title: `${gaps.length} pupil${gaps.length === 1 ? "'s" : "s'"} classwork and exam marks don't match`, detail: 'Their continuous assessment and exam percentages differ by more than 45 points. Often a mark in the wrong column.', studentIds: gaps.map((s) => s.studentId) });
    }
  }

  // Big moves since last term.
  const jumps = entered.filter((s) => input.previous.has(s.studentId) && Math.abs(s.total! - input.previous.get(s.studentId)!) >= 30);
  if (jumps.length) {
    out.push({ code: 'BIG_CHANGE', severity: jumps.length >= 5 ? 'medium' : 'info', title: `${jumps.length} pupil${jumps.length === 1 ? '' : 's'} moved 30 points or more since last term`, detail: 'Large rises or falls can be real, but are worth a second look.', studentIds: jumps.map((s) => s.studentId) });
  }
  const paired = entered.filter((s) => input.previous.has(s.studentId));
  if (paired.length >= 10) {
    const now = mean(paired.map((s) => s.total!));
    const before = mean(paired.map((s) => input.previous.get(s.studentId)!));
    if (Math.abs(now - before) >= 20) {
      out.push({ code: 'CLASS_SHIFT', severity: 'high', title: `Class average ${now > before ? 'rose' : 'fell'} ${round1(Math.abs(now - before))} points since last term`, detail: `The same pupils averaged ${round1(before)} last term and ${round1(now)} now.`, studentIds: [] });
    }
  }

  // Too many round numbers.
  if (n >= 15) {
    const round = totals.filter((t) => t % 5 === 0).length;
    if (round / n >= 0.7) {
      out.push({ code: 'ROUND_NUMBERS', severity: 'medium', title: `${Math.round((round / n) * 100)}% of totals end in 0 or 5`, detail: 'Usually about one in five do. This can mean marks were estimated rather than added up.', studentIds: [] });
    }
  }

  // Same totals as another subject.
  if (n >= 5) {
    for (const o of input.otherSheets) {
      const both = entered.filter((s) => o.totals.has(s.studentId));
      if (both.length < 5) continue;
      const same = both.filter((s) => o.totals.get(s.studentId) === s.total).length;
      if (same / both.length >= 0.9) {
        out.push({ code: 'COPIED_SHEET', severity: 'high', title: `Same totals as ${o.subject}`, detail: `${same} of ${both.length} pupils have exactly the same total in both subjects. One sheet may have been copied from the other.`, studentIds: [] });
      }
    }
  }

  // Unusually high or low average.
  if (n >= 10) {
    const m = mean(totals);
    if (m >= 85) out.push({ code: 'HIGH_AVERAGE', severity: 'info', title: `Class average is ${round1(m)}`, detail: 'Much higher than usual. Worth checking the marks before approving.', studentIds: [] });
    if (m < 25) out.push({ code: 'LOW_AVERAGE', severity: 'info', title: `Class average is ${round1(m)}`, detail: 'Much lower than usual. Check the marks, and whether the class needs extra support.', studentIds: [] });
  }

  // Marks changed after the teacher submitted.
  if (input.submittedAt) {
    const late = entered.filter((s) => s.updatedAt.getTime() > input.submittedAt!.getTime() + 60_000);
    if (late.length) {
      out.push({ code: 'CHANGED_AFTER_SUBMIT', severity: 'medium', title: `${late.length} mark${late.length === 1 ? ' was' : 's were'} changed after submission`, detail: 'Scores were edited after the teacher submitted the sheet. Check who changed them in the activity log.', studentIds: late.map((s) => s.studentId) });
    }
  }

  const order: Record<Severity, number> = { high: 0, medium: 1, info: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}
