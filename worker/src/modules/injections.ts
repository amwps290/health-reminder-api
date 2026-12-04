import { Hono } from "hono";
import { z } from "zod";
import { AppError, conflict, notFound } from "../core/errors";
import { parseJson } from "../core/http";
import { isDateString, isInstantString, isTimeString } from "../core/time";
import { DEFAULT_PROFILE_ID, getConfig, type AppContext } from "../core/types";
import { sendBarkTest } from "../integrations/bark";
import { getInjectionRotation, isInjectionPlanDate, type InjectionSchedule } from "../scheduler/injection-rotation";
import { regenerateInjectionJobs } from "../scheduler/materialize";
import { injectionMessage, nextInjectionOccurrence } from "../scheduler/messages";

const injectionInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    dose: z.string().trim().max(120).default(""),
    site: z.string().trim().max(120).default(""),
    instructions: z.string().trim().max(1000).default(""),
    startDate: z.string().refine(isDateString, "必须是 YYYY-MM-DD 日期"),
    endDate: z.string().refine(isDateString, "必须是 YYYY-MM-DD 日期").nullable().default(null),
    localTime: z.string().refine(isTimeString, "必须是 HH:mm 时间"),
    intervalDays: z.number().int().min(1).max(365),
    firstSide: z.enum(["left", "right"]),
    enabled: z.boolean().default(true),
  })
  .refine((value) => !value.endDate || value.endDate >= value.startDate, {
    message: "结束日期不能早于开始日期",
    path: ["endDate"],
  });

type InjectionInput = z.infer<typeof injectionInput>;

const injectionRecordInput = z
  .object({
    scheduledDate: z.string().refine(isDateString, "必须是 YYYY-MM-DD 日期"),
    status: z.enum(["completed", "skipped", "rescheduled"]),
    completedAt: z.string().refine(isInstantString, "必须是 RFC3339 时间").nullable().default(null),
    actualSide: z.enum(["left", "right"]).nullable().default(null),
    rescheduledTo: z.string().refine(isDateString, "必须是 YYYY-MM-DD 日期").nullable().default(null),
    notes: z.string().trim().max(1000).default(""),
  })
  .superRefine((value, context) => {
    if (value.status === "completed" && (!value.completedAt || !value.actualSide)) {
      context.addIssue({ code: "custom", message: "完成记录必须填写实际时间和注射侧别" });
    }
    if (value.status === "rescheduled" && !value.rescheduledTo) {
      context.addIssue({ code: "custom", message: "改期记录必须填写新日期" });
    }
  });

export interface InjectionRow extends InjectionSchedule {
  id: string;
  name: string;
  dose: string;
  site: string;
  instructions: string;
  enabled: number;
  version: number;
  materialized_through: string | null;
  created_at: string;
  updated_at: string;
}

interface InjectionRecordRow {
  id: string;
  plan_id: string;
  scheduled_date: string;
  status: "completed" | "skipped" | "rescheduled";
  completed_at: string | null;
  actual_side: "left" | "right" | null;
  rescheduled_to: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
}

export const injectionRoutes = new Hono<AppContext>();

injectionRoutes.post("/test-notification", async (context) => {
  const input = await parseJson(context, injectionInput);
  const occurrence = nextInjectionOccurrence(input);
  if (!occurrence) {
    throw new AppError(400, "NO_FUTURE_INJECTION", "计划范围内没有下一次注射");
  }
  const message = injectionMessage(input, occurrence.side);
  const result = await sendBarkTest(context.env, message);
  return context.json({
    data: {
      accepted: true,
      title: message.title,
      body: message.body,
      scheduledDate: occurrence.date,
      side: occurrence.side,
      ...result,
    },
  });
});

injectionRoutes.get("/", async (context) => {
  const { results } = await context.env.DB
    .prepare(
      `SELECT p.id, p.name, p.dose, p.site, p.instructions, p.start_date, p.end_date, p.local_time,
              timezone, interval_days, first_side, enabled, version,
              materialized_through, p.created_at, p.updated_at
       FROM injection_plans p
       WHERE profile_id = ?
       ORDER BY enabled DESC, name`,
    )
    .bind(DEFAULT_PROFILE_ID)
    .all<InjectionRow>();
  return context.json({ data: await Promise.all(results.map((row) => serializeInjection(context.env.DB, row))) });
});

injectionRoutes.get("/:id/records", async (context) => {
  const id = context.req.param("id");
  await getInjection(context.env.DB, id);
  const { results } = await context.env.DB
    .prepare(
      `SELECT id, plan_id, scheduled_date, status, completed_at, actual_side,
              rescheduled_to, notes, created_at, updated_at
       FROM injection_records WHERE plan_id = ?
       ORDER BY scheduled_date DESC, created_at DESC`,
    )
    .bind(id)
    .all<InjectionRecordRow>();
  return context.json({ data: results.map(serializeInjectionRecord) });
});

injectionRoutes.post("/:id/records", async (context) => {
  const id = context.req.param("id");
  const plan = await getInjection(context.env.DB, id);
  const input = await parseJson(context, injectionRecordInput);
  const now = new Date();
  validateInjectionRecord(plan, input, now);
  const timestamp = now.toISOString();
  const recordId = crypto.randomUUID();
  await context.env.DB
    .prepare(
      `INSERT INTO injection_records (
         id, plan_id, scheduled_date, status, completed_at, actual_side,
         rescheduled_to, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plan_id, scheduled_date) DO UPDATE SET
         status = excluded.status,
         completed_at = excluded.completed_at,
         actual_side = excluded.actual_side,
         rescheduled_to = excluded.rescheduled_to,
         notes = excluded.notes,
         updated_at = excluded.updated_at`,
    )
    .bind(
      recordId,
      id,
      ...injectionRecordValues(input),
      timestamp,
      timestamp,
    )
    .run();
  await rematerializeAfterRecordChange(context.env.DB, id, now, context.env);
  const record = await context.env.DB
    .prepare(
      `SELECT id, plan_id, scheduled_date, status, completed_at, actual_side,
              rescheduled_to, notes, created_at, updated_at
       FROM injection_records WHERE plan_id = ? AND scheduled_date = ?`,
    )
    .bind(id, input.scheduledDate)
    .first<InjectionRecordRow>();
  return context.json({ data: serializeInjectionRecord(record!) }, 201);
});

injectionRoutes.put("/:id/records/:recordId", async (context) => {
  const id = context.req.param("id");
  const recordId = context.req.param("recordId");
  const plan = await getInjection(context.env.DB, id);
  const record = await getInjectionRecord(context.env.DB, id, recordId);
  const input = await parseJson(context, injectionRecordInput);
  const now = new Date();
  validateInjectionRecord(plan, input, now);
  const result = await context.env.DB.prepare(
    `UPDATE injection_records
     SET scheduled_date = ?, status = ?, completed_at = ?, actual_side = ?, rescheduled_to = ?, notes = ?, updated_at = ?
     WHERE id = ? AND plan_id = ? AND NOT EXISTS (
       SELECT 1 FROM injection_records other WHERE other.plan_id = ? AND other.scheduled_date = ? AND other.id != ?
     )`,
  ).bind(...injectionRecordValues(input), now.toISOString(), record.id, id, id, input.scheduledDate, record.id).run();
  if (!result.meta.changes) {
    await getInjectionRecord(context.env.DB, id, recordId);
    throw conflict("该日期已有执行记录，请先编辑已有记录");
  }
  await rematerializeAfterRecordChange(context.env.DB, id, now, context.env);
  return context.json({ data: serializeInjectionRecord(await getInjectionRecord(context.env.DB, id, recordId)) });
});

injectionRoutes.delete("/:id/records/:recordId", async (context) => {
  const id = context.req.param("id");
  await getInjection(context.env.DB, id);
  const result = await context.env.DB
    .prepare("DELETE FROM injection_records WHERE id = ? AND plan_id = ?")
    .bind(context.req.param("recordId"), id)
    .run();
  if (!result.meta.changes) throw notFound("注射记录");
  await rematerializeAfterRecordChange(context.env.DB, id, new Date(), context.env);
  return context.body(null, 204);
});

injectionRoutes.get("/:id", async (context) => {
  const plan = await getInjection(context.env.DB, context.req.param("id"));
  return context.json({ data: await serializeInjection(context.env.DB, plan) });
});

injectionRoutes.post("/", async (context) => {
  const input = await parseJson(context, injectionInput);
  const id = crypto.randomUUID();
  const now = new Date();
  const timestamp = now.toISOString();
  await context.env.DB
    .prepare(
      `INSERT INTO injection_plans (
         id, profile_id, name, dose, site, instructions, start_date, end_date,
         local_time, timezone, interval_days, first_side, enabled, version,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      id,
      DEFAULT_PROFILE_ID,
      input.name,
      input.dose,
      input.site,
      input.instructions,
      input.startDate,
      input.endDate,
      input.localTime,
      "Asia/Shanghai",
      input.intervalDays,
      input.firstSide,
      input.enabled ? 1 : 0,
      timestamp,
      timestamp,
    )
    .run();
  await regenerateInjectionJobs(context.env.DB, id, now, getConfig(context.env));
  return context.json({ data: await serializeInjection(context.env.DB, await getInjection(context.env.DB, id)) }, 201);
});

injectionRoutes.put("/:id", async (context) => {
  const id = context.req.param("id");
  const input = await parseJson(context, injectionInput);
  await getInjection(context.env.DB, id);
  const now = new Date();
  const timestamp = now.toISOString();
  await context.env.DB
    .prepare(
      `UPDATE injection_plans
       SET name = ?, dose = ?, site = ?, instructions = ?, start_date = ?, end_date = ?,
           local_time = ?, interval_days = ?, first_side = ?, enabled = ?,
           version = version + 1, materialized_through = NULL, updated_at = ?
       WHERE id = ? AND profile_id = ?`,
    )
    .bind(
      input.name,
      input.dose,
      input.site,
      input.instructions,
      input.startDate,
      input.endDate,
      input.localTime,
      input.intervalDays,
      input.firstSide,
      input.enabled ? 1 : 0,
      timestamp,
      id,
      DEFAULT_PROFILE_ID,
    )
    .run();
  await regenerateInjectionJobs(context.env.DB, id, now, getConfig(context.env));
  return context.json({ data: await serializeInjection(context.env.DB, await getInjection(context.env.DB, id)) });
});

injectionRoutes.delete("/:id", async (context) => {
  const id = context.req.param("id");
  await getInjection(context.env.DB, id);
  const timestamp = new Date().toISOString();
  await context.env.DB.batch([
    context.env.DB
      .prepare(
        `UPDATE notification_jobs SET status = 'canceled', updated_at = ?
         WHERE source_type = 'injection' AND source_id = ?
           AND status IN ('pending', 'processing', 'retry')`,
      )
      .bind(timestamp, id),
    context.env.DB.prepare("DELETE FROM injection_plans WHERE id = ?").bind(id),
  ]);
  return context.body(null, 204);
});

async function getInjection(database: D1Database, id: string): Promise<InjectionRow> {
  const row = await database
    .prepare(
      `SELECT p.id, p.name, p.dose, p.site, p.instructions, p.start_date, p.end_date, p.local_time,
              timezone, interval_days, first_side, enabled, version,
              materialized_through, p.created_at, p.updated_at
       FROM injection_plans p WHERE p.id = ? AND profile_id = ?`,
    )
    .bind(id, DEFAULT_PROFILE_ID)
    .first<InjectionRow>();
  if (!row) throw notFound("注射计划");
  return row;
}

async function serializeInjection(database: D1Database, row: InjectionRow) {
  const next = row.enabled === 1
    ? (await getInjectionRotation(database, row, new Date())).nextUpcoming()
    : null;
  return {
    id: row.id,
    name: row.name,
    dose: row.dose,
    site: row.site,
    instructions: row.instructions,
    startDate: row.start_date,
    endDate: row.end_date,
    localTime: row.local_time,
    timezone: row.timezone,
    intervalDays: row.interval_days,
    firstSide: row.first_side,
    nextSide: next?.side ?? null,
    nextScheduledDate: next?.date ?? null,
    enabled: row.enabled === 1,
    version: row.version,
    materializedThrough: row.materialized_through,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function rematerializeAfterRecordChange(
  database: D1Database,
  injectionId: string,
  now: Date,
  env: AppContext["Bindings"],
): Promise<void> {
  await database
    .prepare(
      `UPDATE injection_plans
       SET version = version + 1, materialized_through = NULL, updated_at = ?
       WHERE id = ? AND profile_id = ?`,
    )
    .bind(now.toISOString(), injectionId, DEFAULT_PROFILE_ID)
    .run();
  await regenerateInjectionJobs(database, injectionId, now, getConfig(env));
}

async function getInjectionRecord(database: D1Database, planId: string, recordId: string): Promise<InjectionRecordRow> {
  const record = await database.prepare("SELECT * FROM injection_records WHERE id = ? AND plan_id = ?")
    .bind(recordId, planId).first<InjectionRecordRow>();
  if (!record) throw notFound("注射记录");
  return record;
}

function validateInjectionRecord(plan: InjectionSchedule, input: z.infer<typeof injectionRecordInput>, now: Date): void {
  if (input.status === "completed" && Date.parse(input.completedAt!) > now.getTime()) {
    throw new AppError(400, "FUTURE_COMPLETION_TIME", "实际完成时间不能晚于当前时间");
  }
  if (input.status !== "completed" && !isInjectionPlanDate(plan, input.scheduledDate)) {
    throw new AppError(400, "INVALID_INJECTION_DATE", "跳过或改期时，原日期必须在注射计划内");
  }
  if (input.status === "rescheduled" && input.rescheduledTo === input.scheduledDate) {
    throw new AppError(400, "UNCHANGED_INJECTION_DATE", "改期日期不能和原计划日期相同");
  }
}

function injectionRecordValues(input: z.infer<typeof injectionRecordInput>) {
  return [
    input.scheduledDate,
    input.status,
    input.status === "completed" ? new Date(input.completedAt!).toISOString() : null,
    input.status === "completed" ? input.actualSide : null,
    input.status === "rescheduled" ? input.rescheduledTo : null,
    input.notes,
  ] as const;
}

function serializeInjectionRecord(row: InjectionRecordRow) {
  return {
    id: row.id,
    planId: row.plan_id,
    scheduledDate: row.scheduled_date,
    status: row.status,
    completedAt: row.completed_at,
    actualSide: row.actual_side,
    rescheduledTo: row.rescheduled_to,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
