import { addDays, fromKey, todayKey, toKey } from './dates';
import { AppState, FocusEntry, StudyKind, Task } from './types';

export const KIND_LABEL: Record<StudyKind, string> = { class: 'Class', study: 'Self study' };
export const KIND_ICON: Record<StudyKind, string> = { class: 'school-outline', study: 'book-outline' };

/** YYYY-MM-DD of an epoch-ms time, in local time. */
export const dayKeyOf = (ms: number) => toKey(new Date(ms));

export const clockTime = (ms: number) => {
  const d = new Date(ms);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

export const entryMinutes = (e: FocusEntry) => Math.max(0, (e.end - e.start) / 60000);

/** Start of the local day after the one containing `ms`. */
const nextMidnight = (ms: number) => {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
};

/** Split the stretch start → end at local midnights: [dayKey, from, to] for every day it touches. */
export function splitByDay(start: number, end: number): [string, number, number][] {
  const out: [string, number, number][] = [];
  let from = start;
  while (from < end) {
    const to = Math.min(end, nextMidnight(from));
    out.push([dayKeyOf(from), from, to]);
    from = to;
  }
  return out;
}

/** Sessions on one day, cut to that day – a session running past midnight shows on both days. */
export function entriesOn(entries: FocusEntry[], key: string) {
  const { from, to } = dayBounds(key);
  return entries
    .filter((e) => e.start < to && e.end > from)
    .map((e) => (e.start >= from && e.end <= to ? e : { ...e, start: Math.max(e.start, from), end: Math.min(e.end, to) }))
    .sort((a, b) => a.start - b.start);
}

type LogSource = Pick<AppState, 'focusLog' | 'focusEntries'>;
const logCache = new WeakMap<FocusEntry[], { focusLog: Record<string, number>; log: Record<string, number> }>();

/**
 * Minutes studied per day, as shown everywhere (streaks, heatmap, totals, rewards).
 *
 * Since the session log exists every stretch has its real start / end time, so those days are
 * counted from the sessions themselves, on the day the studying actually happened. Older builds
 * added a whole round to the day it was *finished* – a round that ran out while the app was
 * closed landed on the next day and broke the streak. Days before the first session keep the
 * stored total. The saved data itself is never changed.
 */
export function studyLog(s: LogSource): Record<string, number> {
  const hit = logCache.get(s.focusEntries);
  if (hit && hit.focusLog === s.focusLog) return hit.log;
  let log: Record<string, number> = s.focusLog;
  if (s.focusEntries.length) {
    const firstDay = dayKeyOf(Math.min(...s.focusEntries.map((e) => e.start)));
    const ms: Record<string, number> = {};
    for (const e of s.focusEntries) {
      for (const [k, a, b] of splitByDay(e.start, e.end)) ms[k] = (ms[k] ?? 0) + (b - a);
    }
    log = {};
    // the first day is the day the new version arrived: part of it may have been studied on the old one
    for (const k of Object.keys(s.focusLog)) if (k <= firstDay) log[k] = s.focusLog[k];
    for (const k of Object.keys(ms)) {
      const m = Math.round(ms[k] / 60000);
      if (m > (log[k] ?? 0) || (k > firstDay && m > 0)) log[k] = m;
    }
  }
  logCache.set(s.focusEntries, { focusLog: s.focusLog, log });
  return log;
}

const streakCache = new WeakMap<Record<string, number>, { focusLog: Record<string, number>; day: string; log: Record<string, number> }>();

/**
 * Days that count for the streak: a past day counts when either the session log or the saved
 * total says it was studied, so the fix only ever adds back days the old bug took away and
 * never drops one the user already had. Today counts only for time really studied today
 * (a round from last night that was credited to today doesn't light today up).
 */
export function streakLog(s: LogSource): Record<string, number> {
  const log = studyLog(s);
  const today = todayKey();
  const hit = streakCache.get(log);
  if (hit && hit.focusLog === s.focusLog && hit.day === today) return hit.log;
  const out = { ...log };
  for (const k of Object.keys(s.focusLog)) {
    if (k < today && s.focusLog[k] > 0 && !(out[k] > 0)) out[k] = s.focusLog[k];
  }
  streakCache.set(log, { focusLog: s.focusLog, day: today, log: out });
  return out;
}

export interface DayTotals {
  class: number;
  study: number;
  total: number;
}

/**
 * Minutes for one day split into class / study.
 * Older days (before the session log existed) only have a total – that counts as study.
 */
export function dayTotals(s: LogSource, key: string): DayTotals {
  const list = entriesOn(s.focusEntries, key);
  const cls = Math.round(list.filter((e) => e.kind === 'class').reduce((n, e) => n + entryMinutes(e), 0));
  const total = studyLog(s)[key] ?? 0;
  return { class: Math.min(cls, total), study: Math.max(0, total - cls), total };
}

export function range(start: string, days: number) {
  return Array.from({ length: days }, (_, i) => addDays(start, i));
}

/** Monday of the week that contains `key`. */
export function weekStart(key: string) {
  const d = fromKey(key);
  const back = (d.getDay() + 6) % 7;
  return addDays(key, -back);
}

/* ---------------- streaks ---------------- */

export function currentStreak(focusLog: Record<string, number>) {
  let n = 0;
  let day = todayKey();
  if (!focusLog[day]) day = addDays(day, -1); // today not studied yet doesn't break the streak
  while (focusLog[day] > 0) {
    n++;
    day = addDays(day, -1);
  }
  return n;
}

export function bestStreak(focusLog: Record<string, number>) {
  const days = Object.keys(focusLog).filter((k) => focusLog[k] > 0).sort();
  let best = 0;
  let run = 0;
  let prev = '';
  for (const k of days) {
    run = prev && addDays(prev, 1) === k ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
}

/* ---------------- finished work ---------------- */

export interface Finished {
  id: string;
  title: string;
  parent?: string;
  at: number;
  subjectId: string | null;
}

/** Tasks and steps finished between two times (epoch ms). */
export function finishedBetween(tasks: Task[], from: number, to: number): Finished[] {
  const out: Finished[] = [];
  for (const t of tasks) {
    if (t.done && t.completedAt && t.completedAt >= from && t.completedAt < to) {
      out.push({ id: t.id, title: t.title, at: t.completedAt, subjectId: t.subjectId });
    }
    for (const st of t.subtasks) {
      // a step finished together with its whole task is already covered by the task itself
      if (st.done && st.completedAt && st.completedAt >= from && st.completedAt < to && !(t.done && t.completedAt && Math.abs(t.completedAt - st.completedAt) < 2000)) {
        out.push({ id: st.id, title: st.title, parent: t.title, at: st.completedAt, subjectId: t.subjectId });
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export const dayBounds = (key: string) => {
  const from = fromKey(key).getTime();
  return { from, to: fromKey(addDays(key, 1)).getTime() };
};

/* ---------------- lifetime numbers (rewards) ---------------- */

export interface Lifetime {
  hours: number;
  sessions: number;
  bestStreak: number;
  tasksDone: number;
}

export function lifetime(s: Pick<AppState, 'focusLog' | 'focusEntries' | 'tasks'>): Lifetime {
  const log = studyLog(s);
  const minutes = Object.values(log).reduce((n, m) => n + m, 0);
  return {
    hours: minutes / 60,
    sessions: s.focusEntries.length,
    bestStreak: bestStreak(streakLog(s)),
    tasksDone: s.tasks.filter((t) => t.done).length,
  };
}
