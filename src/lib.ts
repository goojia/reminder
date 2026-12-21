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

const SCHEMA_STATEMENTS = schemaSql
  .split(";")
  .map((sql) => sql.replace(/^\s*--.*$/gm, "").trim())
  .filter((sql) => sql !== "");

// 按 db 实例分别缓存：本地和远程（或换一个绑定）的 db 对象不会共用同一个状态。
const schemaEnsured = new WeakMap<D1Database, Promise<void>>();

// isolate 冷启动时补建一次即可，避免每个请求多付 DDL 往返，
// 也让一键部署的人不必先手动跑迁移。
export function ensureSchema(db: D1Database): Promise<void> {
  let ready = schemaEnsured.get(db);
  if (!ready) {
    ready = db
      .batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)))
      .then(() => undefined)
      .catch((error: unknown) => {
        schemaEnsured.delete(db);
        throw error;
      });
    schemaEnsured.set(db, ready);
  }
  return ready;
}

export async function loadTasks(db: D1Database, script: string): Promise<TaskRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM scheduled_tasks WHERE script = ? ORDER BY id")
    .bind(script)
    .all<TaskRow>();
  return results ?? [];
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

// 构造 Intl.DateTimeFormat 比较贵，isolate 里复用同一份实例。
const BEIJING_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  hour12: false,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function beijingClock(now: Date = new Date()): BeijingClock {
  const parts = BEIJING_FORMATTER.formatToParts(now);

  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type);
    return Number(found?.value ?? "0");
  };

  // en-CA + hour12:false 在部分运行时会把午夜给成 24，取模归一到 0–23。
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

export function toUtcDay(yyyymmdd: string): number | null {
  if (!/^\d{8}$/.test(yyyymmdd)) return null;
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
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

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * 按企业微信的 2048 字节上限把多条消息切成若干片。
 *
 * 单条消息本身就可能超过上限（比如很长的提醒文案），这时不能把它硬塞进一片
 * —— 那样整片都会被企业微信拒收。所以超长的单条按字节切成多段，各自成片。
 */
interface Chunk {
  content: string;
  /** 这一片里包含了第几条消息（超长消息会出现在多个片里）。 */
  indices: number[];
}

function chunkMessages(messages: string[]): Chunk[] {
  const chunks: Chunk[] = [];
  let current: string[] = [];
  let currentIndices: number[] = [];
  let size = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push({ content: current.join("\n"), indices: currentIndices });
      current = [];
      currentIndices = [];
      size = 0;
    }
  };

  messages.forEach((message, index) => {
    const bytes = byteLength(message);

    if (bytes > WEBHOOK_LIMIT_BYTES) {
      // 单条就超限：先清空当前片，再把这条按字节硬切。
      flush();
      for (const piece of splitByBytes(message, WEBHOOK_LIMIT_BYTES)) {
        chunks.push({ content: piece, indices: [index] });
      }
      return;
    }

    const cost = bytes + 1; // 片内消息之间用换行分隔，按 +1 估算偏保守
    if (size + cost > WEBHOOK_LIMIT_BYTES) flush();
    current.push(message);
    currentIndices.push(index);
    size += cost;
  });

  flush();
  return chunks;
}

/**
 * 把一段文本按字节上限切分，尽量不切断多字节字符。
 * 用 Array.from 按码点遍历，避免把 emoji / 中文拆成半个字符。
 */
function splitByBytes(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = "";
  let size = 0;

  for (const char of text) {
    const cost = byteLength(char);
    if (size + cost > limit && current !== "") {
      pieces.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += cost;
  }
  if (current !== "") pieces.push(current);
  return pieces;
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
  const chunks = chunkMessages(tasks.map((task) => task.message));
  const errors: string[] = [];
  // 用下标去重：超长消息被切成多片时，只有全部片都发成功才算这条送达。
  const failed = new Set<number>();

  for (const chunk of chunks) {
    const failure = await pushChunk(webhook, chunk.content);
    if (failure) {
      errors.push(failure);
      for (const index of chunk.indices) failed.add(index);
    }
  }

  return {
    sent: tasks.length - failed.size,
    total: tasks.length,
    errors: [...new Set(errors)],
  };
}

export interface CheckResult {
  sent: number;
  message: string;
}

export function ok(message: string): CheckResult {
  return { sent: 0, message };
}
