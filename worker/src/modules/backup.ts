import { Hono } from "hono";
import { AppError } from "../core/errors";
import type { AppContext } from "../core/types";
import { DEFAULT_PROFILE_ID, DEFAULT_TARGET_ID, getConfig } from "../core/types";
import { isDateString, isInstantString, isTimeString } from "../core/time";
import { afterRestoreFloor, currentNotificationSource, noOtherSentJob, RESTORED_QUEUE_FLOOR_KEY } from "../scheduler/job-eligibility";
import { INJECTION_ROTATION_REPAIR_KEY } from "../scheduler/materialize";

const BACKUP_FORMAT = "health-reminder-backup";
const BACKUP_VERSION = 4;
const MAX_BACKUP_BYTES = 10_000_000;
const RESTORE_ENVELOPE_BYTES = 1024;
const RESTORE_CHUNK_BYTES = 128_000;
const encoder = new TextEncoder();
const QUEUED_STATUSES = new Set<DatabaseValue>(["pending", "retry", "processing"]);

type DatabaseValue = string | number | null;
type BackupRow = Record<string, DatabaseValue>;
type BackupData = Record<string, BackupRow[]>;

interface BackupDocument {
  format: string;
  version: number;
  exportedAt: string;
  timezone: string;
  recordCounts: Record<string, number>;
  excluded: string[];
  data: BackupData;
}

interface TableDefinition {
  key: string;
  table: string;
  columns: readonly string[];
  primaryKey: string;
  optionalForVersions?: readonly number[];
}

const TABLES: readonly TableDefinition[] = [
  table("profiles", "profiles", ["id", "display_name", "timezone", "created_at", "updated_at"], "id"),
  table("notificationTargets", "notification_targets", ["id", "profile_id", "channel_type", "label", "enabled", "created_at", "updated_at"], "id"),
  table("medications", "medications", ["id", "profile_id", "name", "dose", "instructions", "enabled", "created_at", "updated_at"], "id"),
  table("medicationSchedules", "medication_schedules", ["id", "medication_id", "schedule_type", "timezone", "start_date", "end_date", "interval_days", "weekdays", "active_days", "rest_days", "version", "materialized_through", "created_at", "updated_at"], "id"),
  table("medicationTimes", "medication_times", ["id", "schedule_id", "local_time", "dose", "sort_order"], "id"),
  table("injectionPlans", "injection_plans", ["id", "profile_id", "name", "dose", "site", "instructions", "start_date", "end_date", "local_time", "timezone", "interval_days", "first_side", "enabled", "version", "materialized_through", "created_at", "updated_at"], "id"),
  { ...table("injectionRecords", "injection_records", ["id", "plan_id", "scheduled_date", "status", "completed_at", "actual_side", "rescheduled_to", "notes", "created_at", "updated_at"], "id"), optionalForVersions: [1] },
  table("events", "events", ["id", "profile_id", "event_type", "title", "event_at", "timezone", "location", "notes", "enabled", "version", "created_at", "updated_at"], "id"),
  table("eventReminders", "event_reminders", ["id", "event_id", "remind_at"], "id"),
  table("medicalNotes", "medical_notes", ["id", "profile_id", "title", "content", "source", "recorded_at", "created_at", "updated_at"], "id"),
  table("questions", "questions", ["id", "profile_id", "event_id", "content", "status", "answer", "sort_order", "created_at", "updated_at"], "id"),
  table("pregnancySettings", "pregnancy_settings", ["profile_id", "calibrated_on", "gestational_days", "created_at", "updated_at"], "profile_id"),
  table("weightRecords", "weight_records", ["id", "profile_id", "measured_on", "weight_kg", "note", "created_at", "updated_at"], "id"),
  table("notificationJobs", "notification_jobs", ["id", "profile_id", "target_id", "source_type", "source_id", "source_version", "dedupe_key", "scheduled_at", "title", "body", "group_name", "urgency", "status", "attempts", "next_attempt_at", "claim_token", "claimed_at", "sent_at", "last_error", "created_at", "updated_at"], "id"),
  { ...table("medicationRecords", "medication_records", ["id", "medication_id", "schedule_id", "job_id", "scheduled_at", "status", "taken_at", "notes", "created_at", "updated_at"], "id"), optionalForVersions: [1, 2] },
  table("notificationDeliveries", "notification_deliveries", ["id", "job_id", "attempted_at", "success", "http_status", "provider_code", "error_code", "created_at"], "id"),
  { ...table("schedulerDailyStats", "scheduler_daily_stats", ["day", "run_count", "success_count", "failed_count", "materialized_count", "claimed_count", "sent_count", "delivery_failed_count", "created_at", "updated_at"], "day"), optionalForVersions: [1] },
];

export const backupRoutes = new Hono<AppContext>();

backupRoutes.get("/export", async (context) => {
  const exportedAt = new Date();
  const data = await readBackupData(context.env.DB);
  const document: BackupDocument = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: exportedAt.toISOString(),
    timezone: getConfig(context.env).timeZone,
    recordCounts: recordCounts(data),
    excluded: ["scheduler_runs", "maintenance_state", "worker_secrets"],
    data,
  };
  const requestedFormat = context.req.query("format")?.toLowerCase() || "json";
  if (!new Set(["json", "csv"]).has(requestedFormat)) {
    throw new AppError(400, "INVALID_BACKUP_FORMAT", "导出格式只能是 json 或 csv");
  }
  const fileDate = exportedAt.toISOString().slice(0, 10);
  const isCsv = requestedFormat === "csv";
  context.header("Content-Type", isCsv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
  context.header("Content-Disposition", `attachment; filename="health-reminder-backup-${fileDate}.${isCsv ? "csv" : "json"}"`);
  context.header("Cache-Control", "no-store");
  context.header("X-Content-Type-Options", "nosniff");
  const body = isCsv ? toCsv(data) : JSON.stringify(document);
  if (!isCsv) assertBackupSize(encoder.encode(body).byteLength);
  return context.body(body);
});

backupRoutes.post("/validate", async (context) => {
  const document = await readDocument(context);
  const preview = await validateBackup(context.env.DB, document);
  return context.json({ data: preview });
});

backupRoutes.post("/restore", async (context) => {
  const payload = await readJsonObject(context, MAX_BACKUP_BYTES + RESTORE_ENVELOPE_BYTES);
  if (payload.confirm !== "RESTORE") {
    throw new AppError(400, "RESTORE_CONFIRMATION_REQUIRED", "恢复操作需要明确确认");
  }
  assertBackupSize(encoder.encode(JSON.stringify(payload.backup)).byteLength);
  const document = normalizeDocument(payload.backup);
  const now = new Date().toISOString();
  const preview = await validateBackup(context.env.DB, document, now);
  const database = context.env.DB;
  const statements: D1PreparedStatement[] = [
    database.prepare("DELETE FROM maintenance_state WHERE key = ?").bind(INJECTION_ROTATION_REPAIR_KEY),
    database.prepare(`INSERT INTO maintenance_state (key, value, updated_at) VALUES (?, ?, ?)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(RESTORED_QUEUE_FLOOR_KEY, now, now),
  ];
  for (const definition of [...TABLES].reverse()) {
    statements.push(context.env.DB.prepare(`DELETE FROM ${definition.table}`));
  }
  for (const definition of TABLES) {
    statements.push(...insertBackupRows(database, definition, document.data[definition.key] || []));
  }
  statements.push(
    database.prepare(
      `UPDATE notification_jobs AS j
       SET status = CASE WHEN ${afterRestoreFloor("j.scheduled_at")} AND ${currentNotificationSource("j")}
                            AND ${noOtherSentJob("j")} THEN 'pending' ELSE 'canceled' END,
           next_attempt_at = NULL, claim_token = NULL, claimed_at = NULL, updated_at = ?
       WHERE status IN ('pending', 'retry', 'processing')`,
    ).bind(now),
    database.prepare("UPDATE medication_schedules SET materialized_through = NULL"),
    database.prepare("UPDATE injection_plans SET materialized_through = NULL"),
  );
  await database.batch(statements);
  return context.json({ data: { restoredAt: now, recordCounts: preview.incoming, queue: preview.queue } });
});

async function readBackupData(database: D1Database): Promise<BackupData> {
  const entries = await Promise.all(TABLES.map(async (definition) => {
    const { results } = await database
      .prepare(`SELECT ${definition.columns.join(", ")} FROM ${definition.table} ORDER BY ${definition.primaryKey}`)
      .all<BackupRow>();
    return [definition.key, results] as const;
  }));
  return Object.fromEntries(entries);
}

function insertBackupRows(database: D1Database, definition: TableDefinition, rows: BackupRow[]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  const values = definition.columns.map((column) => `json_extract(value, '$.${column}')`).join(", ");
  const sql = `INSERT INTO ${definition.table} (${definition.columns.join(", ")}) SELECT ${values} FROM json_each(?)`;
  let chunk: string[] = [];
  let bytes = 2;
  function flush() {
    if (chunk.length) statements.push(database.prepare(sql).bind(`[${chunk.join(",")}]`));
    chunk = [];
    bytes = 2;
  }
  for (const row of rows) {
    const encoded = JSON.stringify(row);
    const size = encoder.encode(encoded).byteLength + 1;
    if (bytes + size > RESTORE_CHUNK_BYTES) flush();
    chunk.push(encoded);
    bytes += size;
  }
  flush();
  return statements;
}

async function validateBackup(database: D1Database, document: BackupDocument, now = new Date().toISOString()) {
  const errors: string[] = [];
  if (document.format !== BACKUP_FORMAT) errors.push("不是健康提醒备份文件");
  if (![1, 2, 3, BACKUP_VERSION].includes(document.version)) errors.push(`不支持备份版本 ${document.version}`);
  if (!Number.isFinite(Date.parse(document.exportedAt))) errors.push("导出时间无效");

  for (const definition of TABLES) {
    const rows = document.data[definition.key];
    const optional = definition.optionalForVersions?.includes(document.version);
    if (!Array.isArray(rows)) {
      if (!optional) errors.push(`缺少数据表 ${definition.key}`);
      document.data[definition.key] = [];
      continue;
    }
    const ids = new Set<DatabaseValue>();
    rows.forEach((row, index) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        errors.push(`${definition.key} 第 ${index + 1} 条不是有效记录`);
        return;
      }
      const keys = Object.keys(row);
      const unknown = keys.filter((key) => !definition.columns.includes(key));
      const missing = definition.columns.filter((column) => !(column in row));
      if (unknown.length) errors.push(`${definition.key} 包含未知字段：${unknown.join("、")}`);
      if (missing.length) errors.push(`${definition.key} 缺少字段：${missing.join("、")}`);
      if (Object.values(row).some((value) => value !== null && typeof value !== "string" && typeof value !== "number")) {
        errors.push(`${definition.key} 第 ${index + 1} 条包含无效字段值`);
      }
      const id = row[definition.primaryKey];
      if (id === null || id === undefined || id === "") {
        errors.push(`${definition.key} 第 ${index + 1} 条缺少主键`);
      } else {
        if (ids.has(id)) errors.push(`${definition.key} 存在重复主键 ${String(id)}`);
        ids.add(id);
      }
    });
    if (document.recordCounts[definition.key] !== undefined && document.recordCounts[definition.key] !== rows.length) {
      errors.push(`${definition.key} 的记录数与文件摘要不一致`);
    }
  }
  if (!errors.length) {
    validateReferences(document.data, errors);
    validateScheduleFields(document.data, errors);
  }
  if (errors.length) {
    throw new AppError(400, "INVALID_BACKUP", `备份校验失败：${errors.slice(0, 8).join("；")}`);
  }

  const existingEntries = await Promise.all(TABLES.map(async (definition) => {
    const row = await database.prepare(`SELECT COUNT(*) AS count FROM ${definition.table}`).first<{ count: number }>();
    return [definition.key, row?.count || 0] as const;
  }));
  return {
    valid: true,
    version: document.version,
    exportedAt: document.exportedAt,
    timezone: document.timezone,
    incoming: recordCounts(document.data),
    existing: Object.fromEntries(existingEntries),
    queue: previewRestoredQueue(document.data, now),
    warnings: [
      "恢复会替换当前 D1 中的业务数据和通知历史",
      "过期、停用或旧版本的待发通知不会重新发送；定时调度会重新补足未来任务",
      "Secrets、Bark device key 与 Worker 配置不包含在备份中",
    ],
  };
}

function validateScheduleFields(data: BackupData, errors: string[]): void {
  if (!data.profiles?.some((row) => row.id === DEFAULT_PROFILE_ID) ||
    !data.notificationTargets?.some((row) => row.id === DEFAULT_TARGET_ID && row.profile_id === DEFAULT_PROFILE_ID)) {
    errors.push("备份缺少默认成员或默认提醒目标");
  }
  const date = (value: DatabaseValue | undefined) => typeof value === "string" && isDateString(value);
  const time = (value: DatabaseValue | undefined) => typeof value === "string" && isTimeString(value);
  const instant = (value: DatabaseValue | undefined) => typeof value === "string" && isInstantString(value)
    && new Date(value).toISOString() === value;
  const interval = (value: DatabaseValue | undefined) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 365;
  for (const key of ["medicationSchedules", "injectionPlans"] as const) {
    for (const row of data[key] || []) {
      if (!validTimeZone(row.timezone) || !date(row.start_date) ||
        (row.end_date !== null && (!date(row.end_date) || String(row.end_date) < String(row.start_date))) ||
        (row.materialized_through !== null && !date(row.materialized_through)) || !interval(row.interval_days) ||
        (key === "injectionPlans" && !time(row.local_time))) {
        errors.push(`${key} 存在无效的时区、计划日期、时间或间隔`);
        break;
      }
    }
  }
  if (data.medicationTimes?.some((row) => !time(row.local_time))) errors.push("服药计划存在无效时间");
  if (data.injectionRecords?.some((row) => !date(row.scheduled_date) ||
    (row.rescheduled_to !== null && !date(row.rescheduled_to)) ||
    (row.completed_at !== null && (typeof row.completed_at !== "string" || !isInstantString(row.completed_at))))) {
    errors.push("注射记录存在无效日期或完成时间");
  }
  if (data.events?.some((row) => !instant(row.event_at)) || data.eventReminders?.some((row) => !instant(row.remind_at))) {
    errors.push("就诊事项存在无效提醒时间");
  }
  if (data.notificationJobs?.some((row) => !instant(row.scheduled_at))) errors.push("通知任务存在无效计划时间");
}

function validTimeZone(value: DatabaseValue | undefined): boolean {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function previewRestoredQueue(data: BackupData, now: string) {
  const enabledMedications = new Map((data.medications || []).filter((row) => row.enabled === 1).map((row) => [row.id, row.profile_id]));
  const enabled = (rows: BackupRow[] = []) => new Map(rows.filter((row) => row.enabled === 1).map((row) => [row.id, row]));
  const events = enabled(data.events);
  const injections = enabled(data.injectionPlans);
  const schedules = new Map((data.medicationSchedules || []).filter((row) => enabledMedications.has(row.medication_id))
    .map((row) => [row.id, { version: row.version, profile_id: enabledMedications.get(row.medication_id) }]));
  const jobKey = (row: BackupRow) => JSON.stringify([row.source_type, row.source_id, row.scheduled_at, row.target_id]);
  const jobs = data.notificationJobs || [];
  const sent = new Set(jobs.filter((row) => row.status === "sent").map(jobKey));
  let pending = 0;
  let excluded = 0;
  for (const job of jobs) {
    if (job.status === undefined || !QUEUED_STATUSES.has(job.status)) continue;
    const source = job.source_type === "medication" ? schedules.get(job.source_id)
      : job.source_type === "injection" ? injections.get(job.source_id)
      : job.source_type === "event" ? events.get(job.source_id) : undefined;
    if (String(job.scheduled_at) > now && source && source.version === job.source_version &&
      source.profile_id === job.profile_id && !sent.has(jobKey(job))) pending += 1;
    else excluded += 1;
  }
  return { pending, excluded };
}

function validateReferences(data: BackupData, errors: string[]): void {
  const ids = (key: string, column = "id") => new Set<DatabaseValue>(
    (data[key] || [])
      .map((row) => row[column])
      .filter((value): value is DatabaseValue => value !== undefined),
  );
  const profiles = ids("profiles");
  const medications = ids("medications");
  const schedules = ids("medicationSchedules");
  const plans = ids("injectionPlans");
  const events = ids("events");
  const targets = ids("notificationTargets");
  const jobs = ids("notificationJobs");
  checkReferences(data.notificationTargets, "profile_id", profiles, "notificationTargets", errors);
  checkReferences(data.medications, "profile_id", profiles, "medications", errors);
  checkReferences(data.medicationSchedules, "medication_id", medications, "medicationSchedules", errors);
  checkReferences(data.medicationTimes, "schedule_id", schedules, "medicationTimes", errors);
  checkReferences(data.medicationRecords, "medication_id", medications, "medicationRecords", errors);
  checkReferences(data.medicationRecords, "schedule_id", schedules, "medicationRecords", errors);
  checkReferences(data.injectionPlans, "profile_id", profiles, "injectionPlans", errors);
  checkReferences(data.injectionRecords, "plan_id", plans, "injectionRecords", errors);
  checkReferences(data.events, "profile_id", profiles, "events", errors);
  checkReferences(data.eventReminders, "event_id", events, "eventReminders", errors);
  checkReferences(data.medicalNotes, "profile_id", profiles, "medicalNotes", errors);
  checkReferences(data.questions, "profile_id", profiles, "questions", errors);
  checkReferences(data.questions, "event_id", events, "questions", errors, true);
  checkReferences(data.pregnancySettings, "profile_id", profiles, "pregnancySettings", errors);
  checkReferences(data.weightRecords, "profile_id", profiles, "weightRecords", errors);
  checkReferences(data.notificationJobs, "profile_id", profiles, "notificationJobs", errors);
  checkReferences(data.notificationJobs, "target_id", targets, "notificationJobs", errors);
  checkReferences(data.notificationDeliveries, "job_id", jobs, "notificationDeliveries", errors);
  checkReferences(data.medicationRecords, "job_id", jobs, "medicationRecords", errors, true);
}

function checkReferences(
  rows: BackupRow[] | undefined,
  column: string,
  targets: Set<DatabaseValue>,
  label: string,
  errors: string[],
  nullable = false,
): void {
  for (const row of rows || []) {
    const value = row[column];
    if (nullable && value === null) continue;
    if (value === undefined) {
      errors.push(`${label}.${column} 缺少引用值`);
      continue;
    }
    if (!targets.has(value)) errors.push(`${label}.${column} 引用了不存在的记录 ${String(value)}`);
  }
}

async function readDocument(context: Parameters<typeof readJsonObject>[0]): Promise<BackupDocument> {
  return normalizeDocument(await readJsonObject(context));
}

async function readJsonObject(
  context: { req: { raw: Request } },
  maxBytes = MAX_BACKUP_BYTES,
): Promise<Record<string, unknown>> {
  const reader = context.req.raw.body?.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  const chunks: string[] = [];
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          assertBackupSize(bytes, maxBytes);
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      reader.releaseLock();
    }
  }
  chunks.push(decoder.decode());
  try {
    const value = JSON.parse(chunks.join("")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
    return value as Record<string, unknown>;
  } catch {
    throw new AppError(400, "INVALID_JSON", "备份文件不是有效 JSON");
  }
}

function assertBackupSize(bytes: number, maxBytes = MAX_BACKUP_BYTES): void {
  if (bytes > maxBytes) {
    throw new AppError(413, "BACKUP_TOO_LARGE", "管理端支持最大 10 MB 的 JSON 备份；更大的数据请用 Cloudflare D1 备份恢复");
  }
}

function normalizeDocument(value: unknown): BackupDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, "INVALID_BACKUP", "备份文件结构无效");
  }
  const input = value as Record<string, unknown>;
  if (!input.data || typeof input.data !== "object" || Array.isArray(input.data)) {
    throw new AppError(400, "INVALID_BACKUP", "备份文件缺少 data");
  }
  const document: BackupDocument = {
    format: String(input.format || ""),
    version: Number(input.version),
    exportedAt: String(input.exportedAt || ""),
    timezone: String(input.timezone || ""),
    recordCounts: input.recordCounts && typeof input.recordCounts === "object"
      ? input.recordCounts as Record<string, number>
      : {},
    excluded: Array.isArray(input.excluded) ? input.excluded.map(String) : [],
    data: input.data as BackupData,
  };
  if (document.version <= 3) {
    const schedules = document.data.medicationSchedules;
    if (Array.isArray(schedules)) {
      schedules.forEach((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return;
        row.interval_days = 1;
        row.weekdays = 127;
        row.active_days = 1;
        row.rest_days = 0;
      });
    }
    const times = document.data.medicationTimes;
    if (Array.isArray(times)) {
      times.forEach((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return;
        row.dose = "";
      });
    }
  }
  return document;
}

function recordCounts(data: BackupData): Record<string, number> {
  return Object.fromEntries(TABLES.map((definition) => [definition.key, data[definition.key]?.length || 0]));
}

function toCsv(data: BackupData): string {
  const lines = ["table,row_json"];
  for (const definition of TABLES) {
    for (const row of data[definition.key] || []) {
      lines.push(`${csvCell(definition.key)},${csvCell(JSON.stringify(row))}`);
    }
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function table(
  key: string,
  name: string,
  columns: readonly string[],
  primaryKey: string,
): TableDefinition {
  return { key, table: name, columns, primaryKey };
}
