import {
  addLocalDays,
  compareDates,
  dateInTimeZone,
  differenceInLocalDays,
  eachLocalDate,
  earlierDate,
  laterDate,
  localDateTimeToInstant,
} from "../core/time";
import { DEFAULT_PROFILE_ID, DEFAULT_TARGET_ID, type AppConfig } from "../core/types";
import { getInjectionRotation, type InjectionSchedule, type InjectionSide } from "./injection-rotation";
import { afterRestoreFloor, currentNotificationSource } from "./job-eligibility";
import { eventMessage, injectionMessage, medicationMessage } from "./messages";

export const INJECTION_ROTATION_REPAIR_KEY = "injection_rotation_queue_v1";

interface MedicationScheduleRow {
  schedule_id: string;
  medication_id: string;
  name: string;
  dose: string;
  instructions: string;
  schedule_type: "daily" | "interval_days" | "weekly" | "cycle";
  timezone: string;
  start_date: string;
  end_date: string | null;
  interval_days: number;
  weekdays: number;
  active_days: number;
  rest_days: number;
  version: number;
  materialized_through: string | null;
}

interface MedicationTimeRow {
  local_time: string;
  dose: string;
}

interface EventRow {
  id: string;
  event_type: string;
  title: string;
  event_at: string;
  location: string;
  notes: string;
  version: number;
}

interface EventReminderRow {
  remind_at: string;
}

interface InjectionPlanRow extends InjectionSchedule {
  id: string;
  name: string;
  dose: string;
  site: string;
  instructions: string;
  enabled: number;
  version: number;
  materialized_through: string | null;
}

interface JobDraft {
  id: string;
  sourceType: "medication" | "event" | "injection";
  sourceId: string;
  sourceVersion: number;
  dedupeKey: string;
  scheduledAt: string;
  title: string;
  body: string;
  groupName: string;
  injectionDay?: [start: string, end: string];
}

type MaterializationFailure = (source: "medication" | "injection", id: string, error: unknown) => void;

export async function regenerateMedicationJobs(
  database: D1Database,
  medicationId: string,
  now: Date,
  config: AppConfig,
): Promise<number> {
  const schedule = await getMedicationSchedule(database, medicationId);
  if (!schedule) return 0;

  await database.batch([
    database
      .prepare(
        `UPDATE notification_jobs
         SET status = 'canceled', updated_at = ?
         WHERE source_type = 'medication' AND source_id = ? AND source_version < ?
           AND status IN ('pending', 'retry')`,
      )
      .bind(now.toISOString(), schedule.schedule_id, schedule.version),
    database
      .prepare("UPDATE medication_schedules SET materialized_through = NULL WHERE id = ? AND version = ?")
      .bind(schedule.schedule_id, schedule.version),
  ]);

  schedule.materialized_through = null;
  return materializeMedicationSchedule(database, schedule, now, config);
}

export async function topUpMedicationJobs(
  database: D1Database,
  now: Date,
  config: AppConfig,
  onFailure?: MaterializationFailure,
): Promise<number> {
  const { results } = await database
    .prepare(
      `SELECT s.id AS schedule_id, s.medication_id, m.name, m.dose, m.instructions,
              s.schedule_type, s.timezone, s.start_date, s.end_date,
              s.interval_days, s.weekdays, s.active_days, s.rest_days,
              s.version, s.materialized_through
       FROM medication_schedules s
       JOIN medications m ON m.id = s.medication_id
       WHERE m.enabled = 1`,
    )
    .all<MedicationScheduleRow>();

  let count = 0;
  for (const schedule of results) {
    try {
      count += await materializeMedicationSchedule(database, schedule, now, config);
    } catch (error) {
      if (!onFailure) throw error;
      onFailure("medication", schedule.schedule_id, error);
    }
  }
  return count;
}

export async function regenerateEventJobs(
  database: D1Database,
  eventId: string,
  now: Date,
): Promise<number> {
  const event = await database
    .prepare(
      `SELECT id, event_type, title, event_at, location, notes, version
       FROM events WHERE id = ? AND enabled = 1`,
    )
    .bind(eventId)
    .first<EventRow>();
  if (!event) return 0;

  await database
    .prepare(
      `UPDATE notification_jobs SET status = 'canceled', updated_at = ?
       WHERE source_type = 'event' AND source_id = ?
         AND source_version < ? AND status IN ('pending', 'retry')`,
    )
    .bind(now.toISOString(), event.id, event.version)
    .run();

  const { results: reminders } = await database
    .prepare("SELECT remind_at FROM event_reminders WHERE event_id = ? ORDER BY remind_at")
    .bind(event.id)
    .all<EventReminderRow>();
  const jobs = reminders
    .filter((reminder) => Date.parse(reminder.remind_at) >= now.getTime())
    .map((reminder) => createEventJob(event, reminder.remind_at));
  return insertJobs(database, jobs, now);
}

export async function regenerateInjectionJobs(
  database: D1Database,
  injectionId: string,
  now: Date,
  config: AppConfig,
): Promise<number> {
  const plan = await getInjectionPlan(database, injectionId);
  if (!plan) return 0;

  await database.batch([
    database
      .prepare(
        `UPDATE notification_jobs
         SET status = 'canceled', updated_at = ?
         WHERE source_type = 'injection' AND source_id = ? AND source_version < ?
           AND status IN ('pending', 'retry')`,
      )
      .bind(now.toISOString(), plan.id, plan.version),
    database
      .prepare("UPDATE injection_plans SET materialized_through = NULL WHERE id = ? AND version = ?")
      .bind(plan.id, plan.version),
  ]);

  plan.materialized_through = null;
  if (plan.enabled !== 1) return 0;

  try {
    return await materializeInjectionPlan(database, plan, now, config);
  } catch (error) {
    console.error(JSON.stringify({
      event: "injection_regenerate_failed",
      injectionId,
      errorCode: error instanceof Error ? error.name : "UNKNOWN_ERROR",
    }));
    // Leave the marker reset so the next scheduler run can retry the same dates.
    throw error;
  }
}

export async function topUpInjectionJobs(
  database: D1Database,
  now: Date,
  config: AppConfig,
  onFailure?: MaterializationFailure,
): Promise<number> {
  const { results } = await database
    .prepare(
      `SELECT id, name, dose, site, instructions, start_date, end_date, local_time,
              timezone, interval_days, first_side, enabled, version, materialized_through
       FROM injection_plans WHERE enabled = 1`,
    )
    .all<InjectionPlanRow>();

  const repaired = await database.prepare("SELECT value FROM maintenance_state WHERE key = ?")
    .bind(INJECTION_ROTATION_REPAIR_KEY).first();
  let count = 0;
  let failed = false;
  for (const plan of results) {
    try {
      count += await materializeInjectionPlan(database, plan, now, config, !repaired);
    } catch (error) {
      failed = true;
      if (!onFailure) throw error;
      onFailure("injection", plan.id, error);
    }
  }
  if (!repaired && !failed) {
    await database.prepare("INSERT OR IGNORE INTO maintenance_state (key, value, updated_at) VALUES (?, 'done', ?)")
      .bind(INJECTION_ROTATION_REPAIR_KEY, now.toISOString()).run();
  }
  return count;
}

async function materializeMedicationSchedule(
  database: D1Database,
  schedule: MedicationScheduleRow,
  now: Date,
  config: AppConfig,
): Promise<number> {
  const today = dateInTimeZone(now, schedule.timezone);
  const horizon = addLocalDays(today, config.horizonDays);
  const from = laterDate(
    schedule.start_date,
    schedule.materialized_through ? addLocalDays(schedule.materialized_through, 1) : today,
  );
  const through = schedule.end_date ? earlierDate(horizon, schedule.end_date) : horizon;

  if (compareDates(from, through) > 0) {
    const marker = schedule.end_date && compareDates(schedule.end_date, horizon) < 0
      ? schedule.end_date
      : horizon;
    await updateMaterializedThrough(database, schedule, marker, now);
    return 0;
  }

  const { results: times } = await database
    .prepare("SELECT local_time, dose FROM medication_times WHERE schedule_id = ? ORDER BY sort_order, local_time")
    .bind(schedule.schedule_id)
    .all<MedicationTimeRow>();

  const jobs: JobDraft[] = [];
  for (const date of eachLocalDate(from, through)) {
    if (!isMedicationDate(schedule, date)) continue;
    for (const time of times) {
      const scheduledAt = localDateTimeToInstant(date, time.local_time, schedule.timezone);
      jobs.push(createMedicationJob(schedule, time, scheduledAt));
    }
  }

  const inserted = await insertJobs(database, jobs, now);
  await updateMaterializedThrough(database, schedule, through, now);
  return inserted;
}

async function materializeInjectionPlan(
  database: D1Database,
  plan: InjectionPlanRow,
  now: Date,
  config: AppConfig,
  repairQueue = false,
): Promise<number> {
  const today = dateInTimeZone(now, plan.timezone);
  const through = addLocalDays(today, config.horizonDays);
  const from = plan.materialized_through ? addLocalDays(plan.materialized_through, 1) : today;
  if (from > through && !repairQueue) return 0;

  const rotation = await getInjectionRotation(database, plan, now);
  if (repairQueue) await repairInjectionQueue(database, plan, rotation, now);
  if (from > through) return 0;

  const jobs: JobDraft[] = [];
  for (let date = rotation.nextDate(from); date && date <= through; date = rotation.nextDate(addLocalDays(date, 1))) {
    jobs.push(createInjectionJob(plan, date, rotation.sideOn(date)));
  }
  const inserted = await insertJobs(database, jobs, now);
  await updateInjectionMaterializedThrough(database, plan, through, now);
  return inserted;
}

async function repairInjectionQueue(
  database: D1Database,
  plan: InjectionPlanRow,
  rotation: Awaited<ReturnType<typeof getInjectionRotation>>,
  now: Date,
): Promise<void> {
  const { results } = await database.prepare(
    `SELECT id, scheduled_at, body FROM notification_jobs
     WHERE source_type = 'injection' AND source_id = ? AND source_version = ? AND status IN ('pending', 'retry', 'failed')`,
  ).bind(plan.id, plan.version).all<{ id: string; scheduled_at: string; body: string }>();
  const updates = results.flatMap((job) => {
    const date = dateInTimeZone(new Date(job.scheduled_at), plan.timezone);
    if (!rotation.hasDate(date)) return [];
    const body = injectionMessage(plan, rotation.sideOn(date)).body;
    if (job.body === body) return [];
    return [database.prepare(
      `UPDATE notification_jobs SET body = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'retry', 'failed')`,
    ).bind(body, now.toISOString(), job.id)];
  });
  for (let offset = 0; offset < updates.length; offset += 75) {
    await database.batch(updates.slice(offset, offset + 75));
  }
}

async function getInjectionPlan(
  database: D1Database,
  injectionId: string,
): Promise<InjectionPlanRow | null> {
  return database
    .prepare(
      `SELECT id, name, dose, site, instructions, start_date, end_date, local_time,
              timezone, interval_days, first_side, enabled, version, materialized_through
       FROM injection_plans WHERE id = ?`,
    )
    .bind(injectionId)
    .first<InjectionPlanRow>();
}

async function getMedicationSchedule(
  database: D1Database,
  medicationId: string,
): Promise<MedicationScheduleRow | null> {
  return database
    .prepare(
      `SELECT s.id AS schedule_id, s.medication_id, m.name, m.dose, m.instructions,
              s.schedule_type, s.timezone, s.start_date, s.end_date,
              s.interval_days, s.weekdays, s.active_days, s.rest_days,
              s.version, s.materialized_through
       FROM medication_schedules s
       JOIN medications m ON m.id = s.medication_id
       WHERE m.id = ? AND m.enabled = 1`,
    )
    .bind(medicationId)
    .first<MedicationScheduleRow>();
}

function createMedicationJob(
  schedule: MedicationScheduleRow,
  time: MedicationTimeRow,
  scheduledAt: Date,
): JobDraft {
  const iso = scheduledAt.toISOString();
  const message = medicationMessage({
    ...schedule,
    dose: time.dose || schedule.dose,
  });
  return {
    id: crypto.randomUUID(),
    sourceType: "medication",
    sourceId: schedule.schedule_id,
    sourceVersion: schedule.version,
    dedupeKey: `medication:${schedule.schedule_id}:${schedule.version}:${iso}`,
    scheduledAt: iso,
    title: message.title,
    body: message.body,
    groupName: message.group,
  };
}

function isMedicationDate(schedule: MedicationScheduleRow, date: string): boolean {
  const elapsedDays = differenceInLocalDays(schedule.start_date, date);
  if (elapsedDays < 0) return false;
  if (schedule.schedule_type === "interval_days") {
    return elapsedDays % schedule.interval_days === 0;
  }
  if (schedule.schedule_type === "weekly") {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    return (schedule.weekdays & (1 << weekday)) !== 0;
  }
  if (schedule.schedule_type === "cycle") {
    return elapsedDays % (schedule.active_days + schedule.rest_days) < schedule.active_days;
  }
  return true;
}

function createEventJob(event: EventRow, remindAt: string): JobDraft {
  const scheduledAt = new Date(remindAt).toISOString();
  const message = eventMessage({ type: event.event_type, ...event });
  return {
    id: crypto.randomUUID(),
    sourceType: "event",
    sourceId: event.id,
    sourceVersion: event.version,
    dedupeKey: `event:${event.id}:${event.version}:${scheduledAt}`,
    scheduledAt,
    title: message.title,
    body: message.body,
    groupName: message.group,
  };
}

function createInjectionJob(plan: InjectionPlanRow, date: string, side: InjectionSide): JobDraft {
  const iso = localDateTimeToInstant(date, plan.local_time, plan.timezone).toISOString();
  const message = injectionMessage(plan, side);
  return {
    id: crypto.randomUUID(),
    sourceType: "injection",
    sourceId: plan.id,
    sourceVersion: plan.version,
    dedupeKey: `injection:${plan.id}:${plan.version}:${iso}`,
    scheduledAt: iso,
    title: message.title,
    body: message.body,
    groupName: message.group,
    injectionDay: [
      localDateTimeToInstant(date, "00:00", plan.timezone).toISOString(),
      localDateTimeToInstant(addLocalDays(date, 1), "00:00", plan.timezone).toISOString(),
    ],
  };
}

async function insertJobs(database: D1Database, jobs: JobDraft[], now: Date): Promise<number> {
  if (jobs.length === 0) return 0;
  let inserted = 0;
  const timestamp = now.toISOString();
  for (let offset = 0; offset < jobs.length; offset += 75) {
    const chunk = jobs.slice(offset, offset + 75);
    const results = await database.batch(
      chunk.map((job) =>
        database
          .prepare(
            `INSERT INTO notification_jobs (
               id, profile_id, target_id, source_type, source_id, source_version,
               dedupe_key, scheduled_at, title, body, group_name, urgency,
               status, attempts, created_at, updated_at
             ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'timeSensitive', 'pending', 0, ?, ?
             FROM (SELECT ? AS source_type, ? AS source_id, ? AS source_version, ? AS profile_id,
                          ? AS scheduled_at, ? AS target_id) draft
             WHERE ${afterRestoreFloor("draft.scheduled_at")} AND ${currentNotificationSource("draft")}
               AND NOT EXISTS (
                 SELECT 1 FROM notification_jobs WHERE source_type = draft.source_type AND source_id = draft.source_id
                   AND target_id = draft.target_id AND (status = 'sent'
                     OR (status = 'processing' AND scheduled_at != draft.scheduled_at)
                     OR (source_version = draft.source_version AND status IN ('pending', 'retry', 'processing')))
                   AND ${job.injectionDay ? 'scheduled_at >= ? AND scheduled_at < ?' : 'scheduled_at = draft.scheduled_at'}
               )
             ON CONFLICT(dedupe_key) DO NOTHING`,
          )
          .bind(
            job.id,
            DEFAULT_PROFILE_ID,
            DEFAULT_TARGET_ID,
            job.sourceType,
            job.sourceId,
            job.sourceVersion,
            job.dedupeKey,
            job.scheduledAt,
            job.title,
            job.body,
            job.groupName,
            timestamp,
            timestamp,
            job.sourceType, job.sourceId, job.sourceVersion, DEFAULT_PROFILE_ID, job.scheduledAt, DEFAULT_TARGET_ID,
            ...(job.injectionDay ?? []),
          ),
      ),
    );
    inserted += results.reduce((total, result) => total + (result.meta.changes || 0), 0);
  }
  return inserted;
}

async function updateMaterializedThrough(
  database: D1Database,
  schedule: MedicationScheduleRow,
  through: string,
  now: Date,
): Promise<void> {
  await database
    .prepare(`UPDATE medication_schedules SET materialized_through = ?, updated_at = ?
              WHERE id = ? AND version = ? AND (materialized_through IS NULL OR materialized_through < ?)`)
    .bind(through, now.toISOString(), schedule.schedule_id, schedule.version, through)
    .run();
}

async function updateInjectionMaterializedThrough(
  database: D1Database,
  plan: InjectionPlanRow,
  through: string,
  now: Date,
): Promise<void> {
  await database
    .prepare(
      `UPDATE injection_plans SET materialized_through = ?, updated_at = ?
       WHERE id = ? AND version = ? AND (materialized_through IS NULL OR materialized_through < ?)`,
    )
    .bind(through, now.toISOString(), plan.id, plan.version, through)
    .run();
}
