import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Baby, CalendarDays, Check, ChevronRight, Clock3, Pencil, Pill, RefreshCw, RotateCcw, SkipForward, Syringe, TriangleAlert } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, jsonBody } from "../api";
import { Modal } from "../components/Modal";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorNotice, LoadingView } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import type { MedicationAdherenceState, MedicationRecord, MedicationRecordStatus, PregnancyStatus, SystemStatus, TimelineJob } from "../types";
import { addDateDays, BUSINESS_TIME_ZONE, fromDateTimeInput, todayInBusinessTimeZone } from "../utils";

const taskKinds = {
  medication: { label: "服药", icon: Pill },
  injection: { label: "注射", icon: Syringe },
  event: { label: "就诊", icon: CalendarDays },
} as const;
const filters = ["all", "medication", "injection", "event"] as const;
const clockFormat = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: BUSINESS_TIME_ZONE,
});
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "full", timeZone: BUSINESS_TIME_ZONE });

export function DashboardPage() {
  const [pregnancyEditorOpen, setPregnancyEditorOpen] = useState(false);
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(tick);
  }, []);
  const queryClient = useQueryClient();
  const range = getTodayRange(now);
  const status = useQuery({
    queryKey: ["system-status"],
    queryFn: () => api<SystemStatus>("/system/status"),
    refetchInterval: 60_000,
  });
  const pregnancy = useQuery({
    queryKey: ["pregnancy"],
    queryFn: () => api<PregnancyStatus>("/pregnancy"),
  });
  const timeline = useQuery({
    queryKey: ["timeline", range.from, range.to],
    queryFn: () => api<TimelineJob[]>(`/timeline?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`),
    refetchInterval: 60_000,
  });
  const recordMedication = useMutation({
    mutationFn: ({ job, recordStatus }: { job: TimelineJob; recordStatus: MedicationRecordStatus }) =>
      api<MedicationRecord>(`/medications/${job.owner_id}/records`, {
        method: "POST",
        ...jsonBody({
          scheduledAt: job.scheduled_at,
          status: recordStatus,
          takenAt: recordStatus === "taken" ? new Date().toISOString() : null,
          notes: "",
        }),
      }),
    onSuccess: async (_, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["timeline"] }),
        queryClient.invalidateQueries({ queryKey: ["medication-records", variables.job.owner_id] }),
      ]);
    },
  });
  const jobs = (timeline.data ?? []).filter((job) => job.status !== "canceled");
  const counts = { all: jobs.length, medication: 0, injection: 0, event: 0 };
  for (const job of jobs) counts[job.source_type] += 1;
  const visibleJobs = filter === "all" ? jobs : jobs.filter((job) => job.source_type === filter);
  const adherenceSummary = summarizeMedicationAdherence(jobs);
  const next = jobs.find((job) => job.status === "pending" && Date.parse(job.scheduled_at) >= now.getTime());

  return (
    <div className="page-container dashboard-page">
      <div className="day-overview">
        <PageHeader title="今日" subtitle={dateFormat.format(now)} />
        <div className="next-reminder" aria-label="下一条待发提醒">
          <Clock3 size={20} aria-hidden="true" />
          <div>
            <span>下一条待发提醒 · 北京时间</span>
            {next ? (
              <strong><time dateTime={next.scheduled_at}>{clockFormat.format(new Date(next.scheduled_at))}</time> · {next.body.split("\n")[0] || next.title}</strong>
            ) : <strong>{timeline.isPending ? "正在加载" : timeline.isError ? "暂时无法获取提醒" : "今天没有后续待发提醒"}</strong>}
          </div>
        </div>
      </div>

      <div className="dashboard-grid">
        <section className="content-section dashboard-timeline" aria-labelledby="timeline-title">
          <div className="section-heading timeline-heading">
            <div><h2 id="timeline-title">今日提醒</h2><p>推送状态与实际执行记录分开显示</p></div>
            {timeline.data && <span className="timeline-count" role="status">{visibleJobs.length} 项</span>}
          </div>
          <div className="timeline-controls">
            <div className="timeline-filters" role="group" aria-label="按提醒类型筛选">
              {filters.map((kind) => (
                <button type="button" key={kind} aria-pressed={filter === kind} onClick={() => setFilter(kind)}>
                  {kind === "all" ? "全部" : taskKinds[kind].label}{timeline.data && <span>{counts[kind]}</span>}
                </button>
              ))}
            </div>
            {(filter === "all" || filter === "medication") && adherenceSummary.total > 0 && (
              <div className="adherence-summary" aria-label="今日服药执行汇总">
                <span className="taken">已服 <strong>{adherenceSummary.taken}</strong></span>
                <span className="skipped">跳过 <strong>{adherenceSummary.skipped}</strong></span>
                <span className="unrecorded">未记录 <strong>{adherenceSummary.unrecorded}</strong></span>
                <span className="upcoming">待服 <strong>{adherenceSummary.upcoming}</strong></span>
              </div>
            )}
          </div>
          {recordMedication.isError && <ErrorNotice message={recordMedication.error.message} />}
          {timeline.isPending && <LoadingView />}
          {timeline.isError && <ErrorNotice message={timeline.error.message} />}
          {!timeline.isPending && !timeline.isError && visibleJobs.length === 0 && (
            <EmptyState title={filter === "all" ? "今天没有提醒" : `今天没有${taskKinds[filter].label}提醒`} />
          )}
          <div className="task-list">
            {visibleJobs.map((job) => (
              <DashboardTask key={job.id} job={job}
                saving={recordMedication.isPending && recordMedication.variables?.job.id === job.id}
                onRecord={(recordStatus) => recordMedication.mutate({ job, recordStatus })} />
            ))}
          </div>
        </section>
        <aside className="dashboard-context" aria-label="孕周与推送状态">
          {pregnancy.isError && <ErrorNotice message={pregnancy.error.message} />}
          {!pregnancy.isError && (
            <PregnancyCard pregnancy={pregnancy.data} loading={pregnancy.isPending} onEdit={() => setPregnancyEditorOpen(true)} />
          )}
          <section className="dashboard-card" aria-labelledby="delivery-overview-title">
            <div className="dashboard-card-title">
              <span className={`dashboard-card-icon ${status.isError ? "unavailable" : status.data?.status ?? ""}`}><Activity size={19} aria-hidden="true" /></span>
              <div><h2 id="delivery-overview-title">通知状态</h2><p>{status.isError ? "无法获取状态" : status.data?.statusMessage ?? "正在检查调度"}</p></div>
            </div>
            <dl className="delivery-metrics">
              <Metric icon={Clock3} label="待发送" value={status.data?.jobs.pending ?? "—"} tone="green" />
              <Metric icon={RefreshCw} label="重试中" value={status.data?.jobs.retrying ?? "—"} tone="amber" />
              <Metric icon={TriangleAlert} label="失败" value={status.data?.jobs.failed ?? "—"} tone="red" />
            </dl>
            <div className="dashboard-card-links">
              <Link className="text-button" to="/system">查看系统状态 <ChevronRight size={15} aria-hidden="true" /></Link>
            </div>
          </section>
        </aside>
      </div>
      {pregnancyEditorOpen && <PregnancyModal pregnancy={pregnancy.data} onClose={() => setPregnancyEditorOpen(false)} />}
    </div>
  );
}

function DashboardTask({ job, saving, onRecord }: {
  job: TimelineJob;
  saving: boolean;
  onRecord: (status: MedicationRecordStatus) => void;
}) {
  const Icon = taskKinds[job.source_type].icon;
  const recording = job.source_type === "medication" && job.owner_id && job.adherence_state;

  return (
    <article className="task-row" aria-label={job.title}>
      <div className="task-time">
        <span className={`task-icon ${job.source_type}`}><Icon size={18} aria-hidden="true" /></span>
        <time dateTime={job.scheduled_at}>{clockFormat.format(new Date(job.scheduled_at))}</time>
      </div>
      <div className="task-main">
        <h3>{job.title}</h3><p>{job.body}</p>
        <div className="task-states">
          <span className="task-state"><span>推送</span><StatusBadge status={job.status} /></span>
          {recording && <span className="task-state"><span>执行</span><span className={`adherence-state ${recording}`}>{adherenceLabels[recording]}</span></span>}
        </div>
        {recording && (
          <div className="task-record-actions" role="group" aria-label={`${job.title}服用结果`}>
            <button type="button" className="taken" aria-pressed={job.adherence_status === "taken"} disabled={saving} onClick={() => onRecord("taken")}>
              <Check size={15} aria-hidden="true" />已服用
            </button>
            <button type="button" className="skipped" aria-pressed={job.adherence_status === "skipped"} disabled={saving} onClick={() => onRecord("skipped")}>
              <SkipForward size={15} aria-hidden="true" />跳过
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

const adherenceLabels: Record<MedicationAdherenceState, string> = {
  taken: "已服用",
  skipped: "已跳过",
  unrecorded: "未记录",
  upcoming: "待服用",
};

function summarizeMedicationAdherence(jobs?: TimelineJob[]) {
  const summary = { total: 0, taken: 0, skipped: 0, unrecorded: 0, upcoming: 0 };
  for (const job of jobs || []) {
    if (!job.adherence_state) continue;
    summary.total += 1;
    summary[job.adherence_state] += 1;
  }
  return summary;
}

function PregnancyCard({ pregnancy, loading, onEdit }: { pregnancy?: PregnancyStatus; loading: boolean; onEdit: () => void }) {
  return (
    <section className="dashboard-card" aria-labelledby="pregnancy-overview-title">
      <div className="dashboard-card-title">
        <span className="dashboard-card-icon pregnancy-icon"><Baby size={20} aria-hidden="true" /></span>
        <h2 id="pregnancy-overview-title">孕周记录</h2>
      </div>
      {loading ? <LoadingView label="正在计算孕周" /> : (
        <>
          <div className="pregnancy-overview">
            {pregnancy?.configured ? (
              <>
                <strong>{pregnancy.currentWeeks} 周 {pregnancy.currentDays} 天</strong>
                <p>预产期 {pregnancy.dueDate} · 校准于 {pregnancy.calibratedOn}</p>
                <p>{pregnancy.daysUntilDue >= 0 ? "距 40 周还有" : "已超过 40 周"} {Math.abs(pregnancy.daysUntilDue)} 天</p>
              </>
            ) : <p>输入校准日期和当时的孕周，之后会按日期更新。</p>}
          </div>
          <div className="dashboard-card-links">
            <Link className="text-button" to="/weights">体重记录 <ChevronRight size={15} aria-hidden="true" /></Link>
            <button type="button" className="text-button" onClick={onEdit}><Pencil size={15} aria-hidden="true" />校准孕周</button>
          </div>
        </>
      )}
    </section>
  );
}

function PregnancyModal({ pregnancy, onClose }: { pregnancy?: PregnancyStatus; onClose: () => void }) {
  const queryClient = useQueryClient();
  const today = pregnancy?.today ?? todayInBusinessTimeZone();
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState(() => ({
    calibratedOn: today,
    weeks: pregnancy?.configured ? pregnancy.currentWeeks : 12,
    days: pregnancy?.configured ? pregnancy.currentDays : 0,
  }));
  const save = useMutation({
    mutationFn: () => api<PregnancyStatus>("/pregnancy", { method: "PUT", ...jsonBody(form) }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["pregnancy"] });
      onClose();
    },
  });
  const reset = useMutation({
    mutationFn: () => api("/pregnancy", { method: "DELETE" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["pregnancy"] });
      onClose();
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    const error = validatePregnancyForm(form, today);
    if (error) {
      setFormError(error);
      return;
    }
    setFormError(null);
    save.mutate();
  }

  return (
    <Modal title="校准孕周" onClose={onClose}>
      <form className="form-stack" onSubmit={submit}>
        {formError && <ErrorNotice message={formError} />}
        {save.isError && <ErrorNotice message={save.error.message} />}
        {reset.isError && <ErrorNotice message={reset.error.message} />}
        <div className="form-grid two-columns">
          <Field label="校准日期"><input type="date" max={today} value={form.calibratedOn} onChange={(event) => setForm({ ...form, calibratedOn: event.target.value })} required /></Field>
          <div className="field-group">
            <span>当天孕周</span>
            <div className="gestation-inputs">
              <label><input type="number" min={0} max={45} value={form.weeks} onChange={(event) => setForm({ ...form, weeks: Number(event.target.value) })} required /><span>周</span></label>
              <label><input type="number" min={0} max={6} value={form.days} onChange={(event) => setForm({ ...form, days: Number(event.target.value) })} required /><span>天</span></label>
            </div>
          </div>
        </div>
        <div className="calibration-preview">
          <Baby size={18} />
          <span>{previewPregnancy(form, today)}</span>
        </div>
        <div className="form-actions split-actions">
          {pregnancy?.configured && <button type="button" className="danger-text-button" onClick={() => reset.mutate()} disabled={reset.isPending}><RotateCcw size={16} />重置</button>}
          <div>
            <button type="button" className="secondary-button" onClick={onClose}>取消</button>
            <button type="submit" className="primary-button" disabled={save.isPending}>{save.isPending ? "保存中" : "保存"}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function Metric({ icon: Icon, label, value, tone }: { icon: typeof Clock3; label: string; value: ReactNode; tone: string }) {
  return <div className={`metric metric-${tone}`}><dt><Icon size={14} aria-hidden="true" />{label}</dt><dd>{value}</dd></div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field-group"><span>{label}</span>{children}</label>;
}

function validatePregnancyForm(form: { calibratedOn: string; weeks: number; days: number }, today?: string): string | null {
  if (!form.calibratedOn) return "请选择校准日期";
  if (today && form.calibratedOn > today) return "校准日期不能晚于今天";
  if (!Number.isInteger(form.weeks) || form.weeks < 0 || form.weeks > 45) return "孕周周数需在 0 到 45 之间";
  if (!Number.isInteger(form.days) || form.days < 0 || form.days > 6) return "孕周天数需在 0 到 6 之间";
  if (form.weeks * 7 + form.days > 315) return "孕周不能超过 45 周";
  return null;
}

function previewPregnancy(form: { calibratedOn: string; weeks: number; days: number }, today: string): string {
  if (validatePregnancyForm(form, today)) return "填写校准日期和孕周后显示预览";
  const totalDays = form.weeks * 7 + form.days + diffDays(form.calibratedOn, today);
  if (totalDays < 0) return "校准日期晚于今天，保存后暂时无法推算";
  return `按今天计算为 ${Math.floor(totalDays / 7)} 周 ${totalDays % 7} 天`;
}

function diffDays(from: string, to: string): number {
  const [fromYear, fromMonth, fromDay] = from.split("-").map(Number);
  const [toYear, toMonth, toDay] = to.split("-").map(Number);
  return Math.round(
    (Date.UTC(toYear!, toMonth! - 1, toDay) - Date.UTC(fromYear!, fromMonth! - 1, fromDay)) /
      86_400_000,
  );
}

function getTodayRange(now: Date) {
  const today = todayInBusinessTimeZone(now);
  const nextMidnight = fromDateTimeInput(`${addDateDays(today, 1)}T00:00`);
  return {
    from: fromDateTimeInput(`${today}T00:00`),
    to: new Date(Date.parse(nextMidnight) - 1).toISOString(),
  };
}
