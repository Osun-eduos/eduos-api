/**
 * Suggests teacher postings that close subject shortages with the least disruption: each move takes a teacher from a
 * school that has more teachers of their subject than its pupils need, to the nearest school that is short, without
 * leaving the first school short in any subject the teacher covers. Greedy, nearest first; good enough to start a
 * conversation, not a final posting list.
 */

export interface SupplyRow {
  schoolId: string;
  code: string;
  pupils: number;
  needed: number;
  teachers: number;
}
export interface SchoolPlace {
  id: string;
  name: string;
  lga: string;
  latitude: number | null;
  longitude: number | null;
}
export interface Teacher {
  id: string;
  name: string;
  staffNumber: string;
  schoolId: string;
  subjects: string[];
}
export interface Move {
  staffId: string;
  staffName: string;
  staffNumber: string;
  subject: string;
  fromSchoolId: string;
  toSchoolId: string;
  distanceKm: number | null;
  sameLga: boolean;
}
export interface PlanOptions {
  withinLga: boolean;
  maxKm: number;
  /** Only plan for this subject's shortages (teachers still count for all their subjects). */
  subject?: string | null;
  maxMoves?: number;
}

export function distanceKm(a: SchoolPlace, b: SchoolPlace): number | null {
  if (a.latitude === null || a.longitude === null || b.latitude === null || b.longitude === null) return null;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371 * 2 * Math.asin(Math.sqrt(h)) * 10) / 10;
}

export function planMoves(rows: SupplyRow[], schools: Map<string, SchoolPlace>, teachers: Teacher[], opts: PlanOptions) {
  const key = (s: string, c: string) => `${s}|${c}`;
  const need = new Map<string, number>();
  const have = new Map<string, number>();
  for (const r of rows) {
    need.set(key(r.schoolId, r.code), r.needed);
    have.set(key(r.schoolId, r.code), r.teachers);
  }
  const gap = (s: string, c: string) => (need.get(key(s, c)) ?? 0) - (have.get(key(s, c)) ?? 0);
  const inFocus = (c: string) => !opts.subject || c === opts.subject;

  const shortfallBefore = new Map<string, number>();
  for (const r of rows) if (inFocus(r.code) && gap(r.schoolId, r.code) > 0) shortfallBefore.set(r.code, (shortfallBefore.get(r.code) ?? 0) + gap(r.schoolId, r.code));

  // Biggest gaps first, then the most pupils affected.
  const short = rows.filter((r) => inFocus(r.code) && gap(r.schoolId, r.code) > 0).sort((a, b) => gap(b.schoolId, b.code) - gap(a.schoolId, a.code) || b.pupils - a.pupils);
  const moved = new Set<string>();
  const moves: Move[] = [];
  const limit = opts.maxMoves ?? 200;
  const canLeave = (t: Teacher) => t.subjects.every((c) => gap(t.schoolId, c) < 0 || !need.has(key(t.schoolId, c)));

  for (const target of short) {
    const to = schools.get(target.schoolId);
    if (!to) continue;
    while (gap(target.schoolId, target.code) > 0 && moves.length < limit) {
      let best: { t: Teacher; km: number | null; rank: number } | null = null;
      for (const t of teachers) {
        if (moved.has(t.id) || t.schoolId === target.schoolId || !t.subjects.includes(target.code)) continue;
        if (gap(t.schoolId, target.code) >= 0 || !canLeave(t)) continue;
        const from = schools.get(t.schoolId);
        if (!from) continue;
        const sameLga = from.lga === to.lga;
        if (opts.withinLga && !sameLga) continue;
        const km = distanceKm(from, to);
        if (km !== null && km > opts.maxKm) continue;
        // Unknown distance: assume a short trip inside the LGA and a long one outside it.
        const rank = km ?? (sameLga ? 15 : 80);
        if (!best || rank < best.rank || (rank === best.rank && gap(t.schoolId, target.code) < gap(best.t.schoolId, target.code))) best = { t, km, rank };
      }
      if (!best) break;
      const t = best.t;
      moved.add(t.id);
      for (const c of t.subjects) {
        have.set(key(t.schoolId, c), (have.get(key(t.schoolId, c)) ?? 0) - 1);
        have.set(key(target.schoolId, c), (have.get(key(target.schoolId, c)) ?? 0) + 1);
      }
      moves.push({ staffId: t.id, staffName: t.name, staffNumber: t.staffNumber, subject: target.code, fromSchoolId: t.schoolId, toSchoolId: target.schoolId, distanceKm: best.km, sameLga: schools.get(t.schoolId)!.lga === to.lga });
    }
  }

  const shortfallAfter = new Map<string, number>();
  for (const r of rows) if (inFocus(r.code) && gap(r.schoolId, r.code) > 0) shortfallAfter.set(r.code, (shortfallAfter.get(r.code) ?? 0) + gap(r.schoolId, r.code));
  const before = [...shortfallBefore.values()].reduce((a, b) => a + b, 0);
  const after = [...shortfallAfter.values()].reduce((a, b) => a + b, 0);
  const remaining = rows.filter((r) => inFocus(r.code) && gap(r.schoolId, r.code) > 0).map((r) => ({ schoolId: r.schoolId, code: r.code, pupils: r.pupils, needed: r.needed, teachers: r.teachers, stillNeeded: gap(r.schoolId, r.code) }));
  return {
    moves,
    remaining,
    shortfallBefore: before,
    shortfallAfter: after,
    closedPct: before ? Math.round(((before - after) / before) * 1000) / 10 : null,
    bySubject: [...shortfallBefore.entries()].map(([code, b]) => ({ code, before: b, after: shortfallAfter.get(code) ?? 0 })).sort((a, b) => b.before - a.before),
  };
}
