export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

export interface TaskRow {
  id: number;
  script: string;
  target_date: string;
  message: string;
  extra: string | null;
  created_at: string;
}

export interface BeijingClock {
  yyyymmdd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

// 建表语句只在 schema.sql 里维护一份：迁移命令用它，运行时也读它，不会走偏。
import schemaSql from "../schema.sql";

let schemaEnsured: Promise<void> | null = null;

// isolate 冷启动时补建一次即可，避免每个请求多付 DDL 往返，
// 也让一键部署的人不必先手动跑迁移。
export function ensureSchema(db: D1Database): Promise<void> {
  if (!schemaEnsured) {
    const statements = schemaSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((sql) => sql.trim())
      .filter((sql) => sql !== "")
      .map((sql) => db.prepare(sql));
    schemaEnsured = db
      .batch(statements)
      .then(() => undefined)
      .catch((error: unknown) => {
        schemaEnsured = null;
        throw error;
      });
  }
  return schemaEnsured;
}

export async function loadTasks(db: D1Database, script: string): Promise<TaskRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM scheduled_tasks WHERE script = ? ORDER BY id")
    .bind(script)
    .all<TaskRow>();
  return results ?? [];
}

export async function countTasks(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db
    .prepare("SELECT script, COUNT(*) AS total FROM scheduled_tasks GROUP BY script")
    .all<{ script: string; total: number }>();
  const counts: Record<string, number> = {};
  for (const row of results ?? []) counts[row.script] = Number(row.total);
  return counts;
}

// 用主键冲突做原子占位：并发触发里只有一个能插入成功，另一个拿到 changes === 0。
export async function claimSlot(db: D1Database, script: string, stamp: string): Promise<boolean> {
  const { meta } = await db
    .prepare("INSERT OR IGNORE INTO push_log (script, stamp) VALUES (?, ?)")
    .bind(script, stamp)
    .run();
  return (meta.changes ?? 0) > 0;
}

export async function replaceTasks(
  db: D1Database,
  script: string,
  records: { target_date: string; message: string; extra: string }[]
): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM scheduled_tasks WHERE script = ?").bind(script),
    ...records.map((r) =>
      db
        .prepare("INSERT INTO scheduled_tasks (script, target_date, message, extra) VALUES (?, ?, ?, ?)")
        .bind(script, r.target_date, r.message, r.extra)
    ),
  ]);
}

export const WEBHOOK_KEY = "webhook";
export const DAILY_TIME_KEY = "daily_time";
export const DEFAULT_DAILY_TIME = "1000";

export async function getSetting(db: D1Database, key: string): Promise<string> {
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? "";
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .bind(key, value)
    .run();
}

export async function getDailyTime(db: D1Database): Promise<string> {
  return (await getSetting(db, DAILY_TIME_KEY)) || DEFAULT_DAILY_TIME;
}

export function beijingClock(now: Date = new Date()): BeijingClock {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);

  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type);
    return Number(found?.value ?? "0");
  };

  const hour = read("hour") % 24;
  const year = read("year");
  const month = read("month");
  const day = read("day");

  return {
    yyyymmdd: `${String(year).padStart(4, "0")}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`,
    year,
    month,
    day,
    hour,
    minute: read("minute"),
  };
}

export function minuteOfDay(clock: BeijingClock): number {
  return clock.hour * 60 + clock.minute;
}

export function parseHHMM(value: string): number | null {
  if (!/^\d{4}$/.test(value)) return null;
  const hour = Number(value.slice(0, 2));
  const minute = Number(value.slice(2, 4));
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

// 后台只需要一条 */30 的 Cron，所以任何目标时刻都向上归到下一个 :00 或 :30。
// 23:31–23:59 归到次日 00:00，用 nextDay 标记"这条属于昨天"。
export const SLOT_MINUTES = 30;

export function snapToSlot(minutes: number): { minute: number; nextDay: boolean } {
  const snapped = Math.ceil(minutes / SLOT_MINUTES) * SLOT_MINUTES;
  return snapped >= 1440 ? { minute: snapped - 1440, nextDay: true } : { minute: snapped, nextDay: false };
}

export function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function toUtcDay(yyyymmdd: string): number | null {
  if (!/^\d{8}$/.test(yyyymmdd)) return null;
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const stamp = Date.UTC(y, m - 1, d);
  const back = new Date(stamp);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    return null;
  }
  return stamp;
}

export function dayDiff(fromUtcDay: number, toUtcDay: number): number {
  return Math.round((toUtcDay - fromUtcDay) / 86_400_000);
}

export function diffInDays(fromYmd: string, toYmd: string): number | null {
  const a = toUtcDay(fromYmd);
  const b = toUtcDay(toYmd);
  if (a === null || b === null) return null;
  return dayDiff(a, b);
}

const WEBHOOK_LIMIT_BYTES = 2048;
const WEBHOOK_TIMEOUT_MS = 8000;

function groupByBytes(messages: string[]): string[][] {
  const encoder = new TextEncoder();
  const groups: string[][] = [];
  let current: string[] = [];
  let size = 0;

  for (const message of messages) {
    const cost = encoder.encode(`${message}\n`).length;
    if (size + cost > WEBHOOK_LIMIT_BYTES && current.length > 0) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(message);
    size += cost;
  }
  if (current.length > 0) groups.push(current);

  return groups;
}

async function pushChunk(webhook: string, content: string): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content } }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return name === "TimeoutError" ? "推送超时" : `推送请求失败（${name || "unknown"}）`;
  }

  if (!response.ok) return `推送被拒绝（HTTP ${response.status}）`;

  const reply = await response.json<{ errcode?: number; errmsg?: string }>().catch(() => null);
  if (!reply) return "推送回复无法解析";
  if (reply.errcode !== 0) return `企业微信拒收（errcode ${reply.errcode} ${reply.errmsg ?? ""}）`.trim();
  return null;
}

export interface DeliverResult {
  sent: number;
  total: number;
  errors: string[];
}

export async function deliver(tasks: TaskRow[], webhook: string): Promise<DeliverResult> {
  const groups = groupByBytes(tasks.map((task) => task.message));
  const errors: string[] = [];
  let sent = 0;

  for (const group of groups) {
    const failure = await pushChunk(webhook, group.join("\n"));
    if (failure) errors.push(failure);
    else sent += group.length;
  }

  return { sent, total: tasks.length, errors: [...new Set(errors)] };
}

export interface CheckResult {
  sent: number;
  message: string;
}

export function ok(message: string, sent = 0): CheckResult {
  return { sent, message };
}
