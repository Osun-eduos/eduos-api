/**
 * Early warning, version 1: a transparent points model over attendance and results, turned into a 0 to 100 risk
 * score. The weights are set by hand from common early-warning practice (attendance below 85-90%, falling grades,
 * failing several subjects). Once a year of pilot data exists, they should be re-fitted against which pupils
 * actually failed or dropped out; the inputs are kept separate so that is a drop-in change.
 */
export const EARLY_WARNING_MODEL = 'rules-v1';

export interface PupilSignals {
  /** Present or late, as a share of register marks this term (0 to 100). */
  attendanceRate: number | null;
  /** Register marks this term. */
  marks: number;
  /** Attendance over the pupil's last 15 register days. */
  recentRate: number | null;
  /** School days absent in a row, counting back from the latest register. */
  absenceStreak: number;
  /** Average of approved subject totals in the latest term with results. */
  latestAverage: number | null;
  /** The same for the term before. */
  previousAverage: number | null;
  /** Subjects below the pass mark in the latest term, and subjects with a total. */
  failing: number;
  subjects: number;
}

export interface Risk {
  score: number;
  level: 'HIGH' | 'MEDIUM' | 'LOW';
  reasons: string[];
  /** Too little data to judge (no attendance and no results). */
  insufficient: boolean;
}

export function pupilRisk(s: PupilSignals): Risk {
  let points = 0;
  const reasons: string[] = [];
  if (s.attendanceRate !== null && s.marks >= 10) {
    if (s.attendanceRate < 75) { points += 3; reasons.push(`Attendance ${s.attendanceRate}% this term`); }
    else if (s.attendanceRate < 85) { points += 1.5; reasons.push(`Attendance ${s.attendanceRate}% this term`); }
  }
  if (s.recentRate !== null && s.recentRate < 70) { points += 2; reasons.push(`Only ${s.recentRate}% present in the last 15 school days`); }
  if (s.absenceStreak >= 5) { points += 3; reasons.push(`Absent ${s.absenceStreak} school days in a row`); }
  else if (s.absenceStreak >= 3) { points += 2; reasons.push(`Absent ${s.absenceStreak} school days in a row`); }
  if (s.latestAverage !== null) {
    if (s.latestAverage < 40) { points += 3; reasons.push(`Average ${s.latestAverage} (below the pass mark)`); }
    else if (s.latestAverage < 50) { points += 1.5; reasons.push(`Average ${s.latestAverage}`); }
  }
  if (s.latestAverage !== null && s.previousAverage !== null) {
    const drop = Math.round((s.previousAverage - s.latestAverage) * 10) / 10;
    if (drop >= 10) { points += 2; reasons.push(`Average fell ${drop} points since last term`); }
    else if (drop >= 5) { points += 1; reasons.push(`Average fell ${drop} points since last term`); }
  }
  if (s.subjects >= 3) {
    if (s.failing * 2 >= s.subjects) { points += 2; reasons.push(`Failing ${s.failing} of ${s.subjects} subjects`); }
    else if (s.failing >= 3) { points += 1; reasons.push(`Failing ${s.failing} subjects`); }
  }
  const insufficient = s.marks < 10 && s.latestAverage === null;
  const score = insufficient ? 0 : Math.round(100 / (1 + Math.exp(-(points - 3.5))));
  return { score, level: score >= 70 ? 'HIGH' : score >= 40 ? 'MEDIUM' : 'LOW', reasons, insufficient };
}

/** Least-squares line through equally spaced points; returns the next value, or null with fewer than two points. */
export function nextInLine(values: number[]): number | null {
  const n = values.length;
  if (n < 2) return null;
  const xs = values.map((_, i) => i);
  const mx = (n - 1) / 2;
  const my = values.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const sxy = xs.reduce((a, x, i) => a + (x - mx) * (values[i] - my), 0);
  const slope = sxy / sxx;
  return Math.round((my + slope * (n - mx)) * 10) / 10;
}

export interface SchoolSignals {
  passRates: number[];
  recentAttendance: number | null;
  earlierAttendance: number | null;
  highRiskPupils: number;
  pupils: number;
}

/** School-level warning: where pass rates and attendance are heading, and how many pupils are at high risk. */
export function schoolOutlook(s: SchoolSignals) {
  const reasons: string[] = [];
  let points = 0;
  const projected = s.passRates.length >= 2 ? Math.max(0, Math.min(100, nextInLine(s.passRates)!)) : null;
  const last = s.passRates.at(-1) ?? null;
  if (projected !== null && projected < 50) { points += 3; reasons.push(`Pass rate on course for about ${projected}% next term`); }
  if (last !== null && s.passRates.length >= 2) {
    const drop = Math.round((s.passRates.at(-2)! - last) * 10) / 10;
    if (drop >= 10) { points += 2; reasons.push(`Pass rate fell ${drop} points last term`); }
  }
  if (s.recentAttendance !== null && s.earlierAttendance !== null) {
    const drop = Math.round((s.earlierAttendance - s.recentAttendance) * 10) / 10;
    if (drop >= 5) { points += 2; reasons.push(`Attendance down ${drop} points over the last four weeks`); }
  }
  if (s.recentAttendance !== null && s.recentAttendance < 80) { points += 1; reasons.push(`Attendance ${s.recentAttendance}% over the last four weeks`); }
  const share = s.pupils ? Math.round((s.highRiskPupils / s.pupils) * 1000) / 10 : 0;
  if (s.highRiskPupils >= 5 && share >= 10) { points += 2; reasons.push(`${s.highRiskPupils} pupils at high risk (${share}%)`); }
  return { projectedPassRate: projected, level: points >= 4 ? 'HIGH' : points >= 2 ? 'MEDIUM' : 'LOW', reasons, points } as const;
}
