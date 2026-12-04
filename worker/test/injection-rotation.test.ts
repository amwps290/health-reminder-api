import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addLocalDays } from "../src/core/time";
import { getConfig } from "../src/core/types";
import { createInjectionRotation, type InjectionExecution } from "../src/scheduler/injection-rotation";
import { INJECTION_ROTATION_REPAIR_KEY, regenerateInjectionJobs, topUpInjectionJobs } from "../src/scheduler/materialize";

const schedule = {
  start_date: "2026-09-29",
  end_date: null,
  local_time: "20:00",
  timezone: "Asia/Shanghai",
  interval_days: 1,
  first_side: "left" as const,
};
const day = "2026-11-28";
const now = new Date(`${day}T00:00:00.000Z`);
const config = getConfig(env);

describe("injection rotation", () => {
  it("generates the same sides in a batch and one day at a time, with an older actual-side anchor", async () => {
    await seedPlan("batch");
    await seedPlan("rolling");
    for (const id of ["batch", "rolling"]) {
      await env.DB.prepare(
        `INSERT INTO injection_records (id, plan_id, scheduled_date, status, completed_at, actual_side, created_at, updated_at)
         VALUES (?, ?, '2026-08-26', 'completed', '2026-08-26T14:04:00.000Z', 'left', ?, ?)`,
      ).bind(`${id}-record`, id, now.toISOString(), now.toISOString()).run();
    }
    await regenerateInjectionJobs(env.DB, "batch", now, { ...config, horizonDays: 4 });
    for (let index = 0; index < 4; index += 1) {
      const date = addLocalDays(day, index);
      await topUpInjectionJobs(env.DB, new Date(`${date}T00:00:00.000Z`), { ...config, horizonDays: 1 });
    }
    expect((await jobs("rolling")).map(({ body }) => body)).toEqual((await jobs("batch")).map(({ body }) => body));
    expect((await jobs("rolling")).map(({ body }) => body.split("腹部")[1])).toEqual(["右侧", "左侧", "右侧", "左侧", "右侧"]);
  });

  it("uses actual time as the anchor and does not advance for skips or a colliding move", () => {
    const rotation = createInjectionRotation({ ...schedule, start_date: day }, [
      execution(day, { status: "completed", actual_side: "right", completed_at: "2026-11-28T12:03:00.000Z" }),
      execution("2026-11-29", { status: "skipped" }),
      execution("2026-11-30", { status: "rescheduled", rescheduled_to: "2026-12-02" }),
    ], new Date("2026-11-30T09:00:00.000Z"));
    expect(rotation.nextUpcoming()).toEqual({ date: "2026-12-01", side: "left" });
    expect(rotation.nextDate("2026-12-02")).toBe("2026-12-02");
    expect(rotation.sideOn("2026-12-02")).toBe("right");
    expect(rotation.sideOn("2026-12-03")).toBe("left");
  });

  it("repairs queued and retry bodies in place while preserving already sent jobs", async () => {
    await seedPlan("repair", day);
    await regenerateInjectionJobs(env.DB, "repair", now, { ...config, horizonDays: 3 });
    const before = await jobs("repair");
    await env.DB.batch([
      env.DB.prepare("DELETE FROM maintenance_state WHERE key = ?").bind(INJECTION_ROTATION_REPAIR_KEY),
      env.DB.prepare("UPDATE notification_jobs SET status = 'sent', body = '历史正文' WHERE id = ?").bind(before[0]!.id),
      env.DB.prepare("UPDATE notification_jobs SET body = '旧正文' WHERE source_id = ? AND status = 'pending'").bind("repair"),
      env.DB.prepare("UPDATE notification_jobs SET status = 'retry', attempts = 1, next_attempt_at = ? WHERE id = ?")
        .bind("2026-11-29T12:10:00.000Z", before[1]!.id),
    ]);
    await topUpInjectionJobs(env.DB, now, { ...config, horizonDays: 3 });
    const after = await jobs("repair");
    expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
    expect(after[0]).toMatchObject({ status: "sent", body: "历史正文" });
    expect(after[1]).toMatchObject({ status: "retry", attempts: 1, next_attempt_at: "2026-11-29T12:10:00.000Z", body: before[1]!.body });
    expect(after.slice(2)).toEqual(before.slice(2));
  });

  it("does not send the same plan date again after changing the time", async () => {
    await seedPlan("dedupe", day);
    await regenerateInjectionJobs(env.DB, "dedupe", now, { ...config, horizonDays: 1 });
    const [sent] = await jobs("dedupe");
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_jobs SET status = 'sent' WHERE id = ?").bind(sent!.id),
      env.DB.prepare("UPDATE injection_plans SET version = 2, local_time = '21:30' WHERE id = ?").bind("dedupe"),
    ]);
    await regenerateInjectionJobs(env.DB, "dedupe", now, { ...config, horizonDays: 1 });
    const active = (await jobs("dedupe")).filter(({ status }) => status !== "canceled");
    expect(active.map(({ status, scheduled_at }) => [status, scheduled_at])).toEqual([
      ["sent", `${day}T12:00:00.000Z`], ["pending", "2026-11-29T13:30:00.000Z"],
    ]);
  });
});

function execution(date: string, change: Partial<InjectionExecution>): InjectionExecution {
  return { scheduled_date: date, status: "skipped", actual_side: null, completed_at: null, rescheduled_to: null, ...change };
}

async function seedPlan(id: string, start = schedule.start_date) {
  await env.DB.prepare(
    `INSERT INTO injection_plans (id, profile_id, name, site, start_date, local_time, timezone, interval_days, first_side, enabled, version, created_at, updated_at)
     VALUES (?, 'default', '轮换测试', '腹部', ?, '20:00', 'Asia/Shanghai', 1, 'left', 1, 1, ?, ?)`,
  ).bind(id, start, now.toISOString(), now.toISOString()).run();
}

async function jobs(id: string) {
  const { results } = await env.DB.prepare(
    `SELECT id, status, body, scheduled_at, attempts, next_attempt_at FROM notification_jobs
     WHERE source_type = 'injection' AND source_id = ? ORDER BY scheduled_at`,
  ).bind(id).all<{ id: string; status: string; body: string; scheduled_at: string; attempts: number; next_attempt_at: string | null }>();
  return results;
}
