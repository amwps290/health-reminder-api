// Aliases are internal SQL identifiers, never request data.
export function currentNotificationSource(job: string): string {
  return `CASE ${job}.source_type
    WHEN 'medication' THEN EXISTS (
      SELECT 1 FROM medication_schedules s JOIN medications m ON m.id = s.medication_id
      WHERE s.id = ${job}.source_id AND s.version = ${job}.source_version AND m.enabled = 1
        AND m.profile_id = ${job}.profile_id
    )
    WHEN 'injection' THEN EXISTS (
      SELECT 1 FROM injection_plans p WHERE p.id = ${job}.source_id AND p.version = ${job}.source_version
        AND p.enabled = 1 AND p.profile_id = ${job}.profile_id
    )
    WHEN 'event' THEN EXISTS (
      SELECT 1 FROM events e WHERE e.id = ${job}.source_id AND e.version = ${job}.source_version
        AND e.enabled = 1 AND e.profile_id = ${job}.profile_id
    )
    ELSE 0 END`;
}

export const RESTORED_QUEUE_FLOOR_KEY = "notification_restore_floor";

export function afterRestoreFloor(scheduledAt: string): string {
  return `${scheduledAt} > COALESCE((SELECT value FROM maintenance_state WHERE key = '${RESTORED_QUEUE_FLOOR_KEY}'), '')`;
}

export function noOtherSentJob(job: string): string {
  return noJobInStatus(job, "sent");
}

export function noOtherProcessingJob(job: string): string {
  return noJobInStatus(job, "processing");
}

function noJobInStatus(job: string, status: "sent" | "processing"): string {
  return `NOT EXISTS (
    SELECT 1 FROM notification_jobs other
    WHERE other.source_type = ${job}.source_type AND other.source_id = ${job}.source_id
      AND other.scheduled_at = ${job}.scheduled_at AND other.target_id = ${job}.target_id
      AND other.status = '${status}'
  )`;
}
