import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { app } from "../src/app";
import { addLocalDays, dateInTimeZone } from "../src/core/time";
import type { Env } from "../src/core/types";
import { dispatchDueJobs } from "../src/scheduler/dispatch";
import { runScheduler } from "../src/scheduler/run";

const localEnv = { ...env, JOB_HORIZON_DAYS: "1" } as Env;
const today = dateInTimeZone(new Date(), "Asia/Shanghai");
const tomorrow = addLocalDays(today, 1);
const past = new Date(Date.now() - 86_400_000).toISOString();
const future = new Date(Date.now() + 86_400_000).toISOString();
const json = { "Content-Type": "application/json" };
const successfulChannel = () => ({ send: vi.fn(async () => ({
  success: true, httpStatus: 200, providerCode: 200, providerMessage: null, errorCode: null,
})) });

function request(path: string, method = "GET", body?: unknown) {
  return app.request(`https://local.test/api/v1${path}`, {
    method,
    headers: { ...json, Authorization: `Bearer ${localEnv.ADMIN_API_TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, localEnv);
}

async function created(response: Response): Promise<string> {
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function reminderJobs(name: string) {
  return (await env.DB.prepare(`SELECT id, source_id, source_version, scheduled_at, status FROM notification_jobs
    WHERE instr(body, ?) > 0 ORDER BY source_version, scheduled_at`).bind(name).all<{
      id: string; source_id: string; source_version: number; scheduled_at: string; status: string;
    }>()).results;
}

it("does not repeat an already notified medication time when the plan is edited", async () => {
  const input = { name: "no-repeat-medication", startDate: tomorrow, endDate: tomorrow, times: ["08:00", "20:00"] };
  const id = await created(await request("/medications", "POST", input));
  const [older, later] = await reminderJobs(input.name);
  await env.DB.prepare("UPDATE notification_jobs SET status = 'sent' WHERE id = ?").bind(older!.id).run();
  const updated = await request(`/medications/${id}`, "PUT", { ...input, dose: "new instructions" });
  expect(updated.status).toBe(200);
  expect((await reminderJobs(input.name)).filter((job) => job.status !== "canceled").map((job) =>
    [job.scheduled_at, job.source_version, job.status])).toEqual([
    [older!.scheduled_at, 1, "sent"], [later!.scheduled_at, 2, "pending"],
  ]);
});

it("keeps a replacement queued while the same medication reminder is in flight", async () => {
  const input = { name: "in-flight-medication", startDate: tomorrow, endDate: tomorrow, times: ["09:00"] };
  const id = await created(await request("/medications", "POST", input));
  const [old] = await reminderJobs(input.name);
  const due = new Date(old!.scheduled_at);
  await env.DB.prepare("UPDATE notification_jobs SET status = 'processing', claimed_at = ? WHERE id = ?")
    .bind(due.toISOString(), old!.id).run();
  expect((await request(`/medications/${id}`, "PUT", { ...input, dose: "replacement" })).status).toBe(200);
  const replacement = (await reminderJobs(input.name)).find((job) => job.source_version === 2)!;
  const channel = successfulChannel();
  await dispatchDueJobs(env.DB, channel, due, 4);
  expect((await reminderJobs(input.name)).find((job) => job.id === replacement.id)?.status).toBe("pending");
  await env.DB.prepare("UPDATE notification_jobs SET status = 'failed' WHERE id = ?").bind(old!.id).run();
  await dispatchDueJobs(env.DB, channel, due, 4);
  expect((await reminderJobs(input.name)).find((job) => job.id === replacement.id)?.status).toBe("sent");
});

it("refuses to retry a failed job after editing and then after deleting its plan", async () => {
  const input = { name: "no-retry-deleted", startDate: tomorrow, endDate: tomorrow, times: ["20:00"] };
  const id = await created(await request("/medications", "POST", input));
  const [old] = await reminderJobs(input.name);
  await env.DB.prepare("UPDATE notification_jobs SET status = 'failed' WHERE id = ?").bind(old!.id).run();
  expect((await request(`/medications/${id}`, "PUT", { ...input, dose: "changed" })).status).toBe(200);
  const newer = (await reminderJobs(input.name)).find((job) => job.source_version === 2)!;
  expect((await request(`/notification-jobs/${old!.id}/retry`, "POST")).status).toBe(409);
  await env.DB.prepare("UPDATE notification_jobs SET status = 'failed' WHERE id = ?").bind(newer.id).run();
  expect((await request(`/medications/${id}`, "DELETE")).status).toBe(204);
  expect((await request(`/notification-jobs/${newer.id}/retry`, "POST")).status).toBe(409);
});

it("restores a safe queue without replaying old reminders, while retaining future ones", async () => {
  const name = "no-replay-backup";
  const oldDay = dateInTimeZone(new Date(past), "Asia/Shanghai");
  await created(await request("/medications", "POST", { name, startDate: oldDay, endDate: tomorrow, times: ["00:00", "20:00"] }));
  const jobs = await reminderJobs(name);
  const old = jobs[0]!;
  const upcoming = jobs.at(-1)!;
  await env.DB.prepare("UPDATE notification_jobs SET scheduled_at = ? WHERE id = ?").bind(past, old.id).run();
  const backup: unknown = await (await request("/backup/export")).json();
  const before = await request("/backup/validate", "POST", backup);
  expect(await before.json()).toMatchObject({ data: { queue: { pending: expect.any(Number), excluded: expect.any(Number) } } });
  const channel = successfulChannel();
  await dispatchDueJobs(env.DB, channel, new Date(), 4);
  expect((await reminderJobs(name)).find((job) => job.id === old.id)?.status).toBe("sent");

  expect((await request("/backup/restore", "POST", { backup, confirm: "RESTORE" })).status).toBe(200);
  const after = await reminderJobs(name);
  expect(after.find((job) => job.id === old.id)?.status).toBe("canceled");
  expect(after.find((job) => job.id === upcoming.id)?.status).toBe("pending");
  channel.send.mockClear();
  await runScheduler(localEnv, new Date(), channel);
  expect(channel.send.mock.calls).not.toContainEqual([expect.objectContaining({ body: expect.stringContaining(name) })]);
});

it("rejects invalid backup timezones but isolates an already stored bad plan during dispatch", async () => {
  const injectionId = await created(await request("/injections", "POST", {
    name: "bad-timezone-fixture", startDate: tomorrow, localTime: "20:00", intervalDays: 1, firstSide: "left",
  }));
  const backup = (await (await request("/backup/export")).json()) as { data: { injectionPlans: Array<{ id: string; timezone: string }> } };
  backup.data.injectionPlans.find((plan) => plan.id === injectionId)!.timezone = "Unknown/Fixture";
  expect((await request("/backup/validate", "POST", backup)).status).toBe(400);
  expect((await request("/backup/restore", "POST", { backup, confirm: "RESTORE" })).status).toBe(400);

  await env.DB.prepare("UPDATE injection_plans SET timezone = 'Unknown/Fixture', materialized_through = NULL WHERE id = ?")
    .bind(injectionId).run();
  const name = "unrelated-due-event";
  await created(await request("/events", "POST", { type: "checkup", title: name, eventAt: future, reminderTimes: [future] }));
  await env.DB.prepare("UPDATE notification_jobs SET scheduled_at = ? WHERE id = ?").bind(new Date().toISOString(), (await reminderJobs(name))[0]!.id).run();
  const channel = successfulChannel();
  const run = await runScheduler(localEnv, new Date(Date.now() + 1000), channel);
  expect(run.materializationFailures).toBeGreaterThanOrEqual(1);
  expect((await reminderJobs(name))[0]?.status).toBe("sent");
});

it("edits injection records in place and rejects skip or move for dates outside the cadence", async () => {
  const id = await created(await request("/injections", "POST", {
    name: "edit-record-fixture", startDate: tomorrow, localTime: "20:00", intervalDays: 2, firstSide: "left",
  }));
  const path = `/injections/${id}/records`;
  const nextPlanned = addLocalDays(tomorrow, 2);
  expect((await request(path, "POST", { scheduledDate: today, status: "rescheduled", rescheduledTo: nextPlanned })).status).toBe(400);
  const recordId = await created(await request(path, "POST", { scheduledDate: tomorrow, status: "skipped" }));
  const updated = await request(`${path}/${recordId}`, "PUT", { scheduledDate: nextPlanned, status: "skipped" });
  expect(updated.status).toBe(200);
  expect(await (await request(path)).json()).toMatchObject({ data: [{ id: recordId, scheduledDate: nextPlanned }] });
  expect(await (await request(`/injections/${id}`)).json()).toMatchObject({ data: { nextScheduledDate: tomorrow } });
});

it("limits the timeline after removing canceled jobs", async () => {
  const date = "2030-05-02";
  const earlier = `${date}T00:00:00.000Z`;
  const later = `${date}T12:00:00.000Z`;
  await env.DB.prepare(`WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM counter WHERE n < 501)
    INSERT INTO notification_jobs (id, profile_id, target_id, source_type, source_id, source_version,
      dedupe_key, scheduled_at, title, body, group_name, status, created_at, updated_at)
    SELECT 'timeline-fixture-' || n, 'default', 'default-bark', 'event', 'timeline-fixture', n, 'timeline-fixture-' || n,
      CASE WHEN n = 501 THEN ? ELSE ? END, 'test', 'test', 'health-event',
      CASE WHEN n = 501 THEN 'pending' ELSE 'canceled' END, ?, ? FROM counter`).bind(later, earlier, earlier, earlier).run();
  const query = new URLSearchParams({ from: earlier, to: later });
  expect(await (await request(`/timeline?${query}`)).json()).toMatchObject({ data: [{ id: "timeline-fixture-501", status: "pending" }] });
});

it("returns a 400 for an invalid event reminder date", async () => {
  const response = await request("/events", "POST", { type: "checkup", title: "test", eventAt: future, reminderTimes: ["not-a-date"] });
  expect(response.status).toBe(400);
});
