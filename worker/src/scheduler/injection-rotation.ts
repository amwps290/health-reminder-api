import { addLocalDays, dateInTimeZone, differenceInLocalDays, localDateTimeToInstant } from "../core/time";

export type InjectionSide = "left" | "right";

export interface InjectionSchedule {
  start_date: string;
  end_date: string | null;
  local_time: string;
  timezone: string;
  interval_days: number;
  first_side: InjectionSide;
}

export interface InjectionExecution {
  scheduled_date: string;
  status: "completed" | "skipped" | "rescheduled";
  completed_at: string | null;
  actual_side: InjectionSide | null;
  rescheduled_to: string | null;
}

export function isInjectionPlanDate(plan: InjectionSchedule, date: string): boolean {
  return date >= plan.start_date && (!plan.end_date || date <= plan.end_date)
    && differenceInLocalDays(plan.start_date, date) % plan.interval_days === 0;
}

export function createInjectionRotation(plan: InjectionSchedule, records: InjectionExecution[], now: Date) {
  const isRegular = (date: string) => isInjectionPlanDate(plan, date);
  const exceptions = new Map<string, boolean>();
  const movedDates = new Set<string>();
  for (const record of records) {
    if (!isRegular(record.scheduled_date)) continue;
    exceptions.set(record.scheduled_date, false);
    if (record.status === "rescheduled" && record.rescheduled_to) movedDates.add(record.rescheduled_to);
  }
  // One reminder per effective date, including when a moved date and a regular date coincide.
  for (const date of movedDates) exceptions.set(date, true);
  const moved = [...movedDates].sort();
  const deltas = [...exceptions].flatMap(([date, active]) => {
    const delta = Number(active) - Number(isRegular(date));
    return delta ? [{ date, delta }] : [];
  });
  const regularLimit = plan.end_date
    ? Math.floor(differenceInLocalDays(plan.start_date, plan.end_date) / plan.interval_days) + 1
    : Infinity;

  function countBefore(date: string): number {
    const regular = Math.ceil(differenceInLocalDays(plan.start_date, date) / plan.interval_days);
    return Math.max(0, Math.min(regularLimit, regular))
      + deltas.reduce((count, entry) => count + (entry.date < date ? entry.delta : 0), 0);
  }

  const anchors = records.flatMap((record) => {
    if (record.status !== "completed" || !record.completed_at || !record.actual_side) return [];
    const time = Date.parse(record.completed_at);
    if (!Number.isFinite(time) || time > now.getTime()) return [];
    const day = dateInTimeZone(new Date(time), plan.timezone);
    const from = localDateTimeToInstant(day, plan.local_time, plan.timezone).getTime() > time
      ? day : addLocalDays(day, 1);
    return [{ time, from, count: countBefore(from), side: oppositeSide(record.actual_side) }];
  }).sort((a, b) => b.time - a.time);

  function sideOn(date: string): InjectionSide {
    const anchor = anchors.find((entry) => entry.from <= date);
    const index = countBefore(date) - (anchor?.count ?? 0);
    const first = anchor?.side ?? plan.first_side;
    return index % 2 === 0 ? first : oppositeSide(first);
  }

  function nextDate(from: string): string | null {
    const elapsed = Math.max(0, differenceInLocalDays(plan.start_date, from));
    let regular = addLocalDays(plan.start_date, Math.ceil(elapsed / plan.interval_days) * plan.interval_days);
    while ((!plan.end_date || regular <= plan.end_date) && exceptions.get(regular) === false) {
      regular = addLocalDays(regular, plan.interval_days);
    }
    const movedDate = moved.find((date) => date >= from);
    if (plan.end_date && regular > plan.end_date) return movedDate ?? null;
    return movedDate && movedDate < regular ? movedDate : regular;
  }

  function nextUpcoming(): { date: string; side: InjectionSide } | null {
    const today = dateInTimeZone(now, plan.timezone);
    const from = localDateTimeToInstant(today, plan.local_time, plan.timezone).getTime() < now.getTime()
      ? addLocalDays(today, 1) : today;
    const date = nextDate(from);
    return date ? { date, side: sideOn(date) } : null;
  }

  return {
    hasDate: (date: string) => exceptions.get(date) ?? isRegular(date),
    nextDate,
    nextUpcoming,
    sideOn,
  };
}

export async function getInjectionRotation(database: D1Database, plan: InjectionSchedule & { id: string }, now: Date) {
  const { results } = await database
    .prepare(
      `SELECT scheduled_date, status, completed_at, actual_side, rescheduled_to
       FROM injection_records WHERE plan_id = ? ORDER BY scheduled_date`,
    )
    .bind(plan.id)
    .all<InjectionExecution>();
  return createInjectionRotation(plan, results, now);
}

function oppositeSide(side: InjectionSide): InjectionSide {
  return side === "left" ? "right" : "left";
}
