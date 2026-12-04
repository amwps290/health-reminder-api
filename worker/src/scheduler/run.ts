import { getConfig, type Env } from "../core/types";
import { BarkChannel, type NotificationChannel } from "../integrations/bark";
import { dispatchDueJobs } from "./dispatch";
import { topUpInjectionJobs, topUpMedicationJobs } from "./materialize";
import { cleanupOldRecords, type RetentionSummary } from "./retention";

export interface SchedulerSummary {
  materialized: number;
  claimed: number;
  sent: number;
  failed: number;
  materializationFailures: number;
}

export async function runScheduler(
  env: Env,
  now = new Date(),
  channel: NotificationChannel = new BarkChannel(env),
): Promise<SchedulerSummary> {
  const runId = crypto.randomUUID();
  const startedAt = now.toISOString();
  await env.DB
    .prepare(
      `INSERT INTO scheduler_runs (id, started_at, outcome)
       VALUES (?, ?, 'running')`,
    )
    .bind(runId, startedAt)
    .run();

  try {
    const config = getConfig(env);
    let materializationFailures = 0;
    function materializationFailed(source: "medication" | "injection", sourceId: string | null, error: unknown) {
      materializationFailures += 1;
      console.error(JSON.stringify({
        event: "materialization_failed", runId, source, sourceId,
        errorCode: error instanceof Error ? error.name : "UNKNOWN_ERROR",
      }));
    }
    let materialized = 0;
    try {
      materialized += await topUpMedicationJobs(env.DB, now, config, materializationFailed);
    } catch (error) {
      materializationFailed("medication", null, error);
    }
    try {
      materialized += await topUpInjectionJobs(env.DB, now, config, materializationFailed);
    } catch (error) {
      materializationFailed("injection", null, error);
    }
    const dispatched = await dispatchDueJobs(env.DB, channel, now, config.maxDeliveryAttempts);
    let retention: RetentionSummary | null = null;
    try {
      retention = await cleanupOldRecords(env.DB, now, config);
    } catch (error) {
      console.error(JSON.stringify({
        event: "retention_cleanup_failed",
        runId,
        errorCode: error instanceof Error ? error.name : "UNKNOWN_ERROR",
      }));
    }
    const finishedAt = new Date().toISOString();
    await env.DB
      .prepare(
        `UPDATE scheduler_runs
         SET finished_at = ?, materialized_count = ?, claimed_count = ?,
             sent_count = ?, failed_count = ?, outcome = ?, error_code = ?
         WHERE id = ?`,
      )
      .bind(
        finishedAt,
        materialized,
        dispatched.claimed,
        dispatched.sent,
        dispatched.failed,
        materializationFailures ? "failed" : "success",
        materializationFailures ? "MATERIALIZATION_FAILED" : null,
        runId,
      )
      .run();

    console.log(JSON.stringify({
      event: "scheduler_complete",
      runId,
      materialized,
      materializationFailures,
      retention,
      ...dispatched,
    }));
    return { materialized, materializationFailures, ...dispatched };
  } catch (error) {
    const errorCode = error instanceof Error ? error.name : "UNKNOWN_ERROR";
    await env.DB
      .prepare(
        `UPDATE scheduler_runs
         SET finished_at = ?, outcome = 'failed', error_code = ?
         WHERE id = ?`,
      )
      .bind(new Date().toISOString(), errorCode, runId)
      .run();
    console.error(JSON.stringify({ event: "scheduler_failed", runId, errorCode }));
    throw error;
  }
}
