import {
  type BeijingClock,
  type Env,
  DAILY_TIME_KEY,
  DEFAULT_DAILY_TIME,
  SLOT_MINUTES,
  WEBHOOK_KEY,
  beijingClock,
  claimSlot,
  countTasks,
  ensureSchema,
  getDailyTime,
  getSetting,
  hhmm,
  loadTasks,
  minuteOfDay,
  parseHHMM,
  replaceTasks,
  setSetting,
  snapToSlot,
} from "./lib";
import { cycle, dailyScripts, findScript, scripts, type ScriptDef } from "./scripts";

const DAY_MS = 86_400_000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function assets(request: Request, env: Env): Promise<Response> {
  return env.ASSETS.fetch(request);
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const data = await request.json<unknown>();
    return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const BAD_BODY = { error: "请求体必须是合法的 JSON 对象" };

function describe(def: ScriptDef) {
  return {
    id: def.id,
    name: def.name,
    icon: def.icon,
    tagline: def.tagline,
    format: def.format,
    example: def.example,
  };
}

async function readScript(def: ScriptDef, env: Env): Promise<Response> {
  const rows = await loadTasks(env.DB, def.key);
  return json({
    text: def.serialize(rows),
    taskCount: rows.length,
  });
}

async function writeScript(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json(BAD_BODY, 400);

  const def = findScript(typeof body.id === "string" ? body.id : "");
  if (!def) return json({ error: "未知的提醒类型" }, 400);

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return json({ error: "任务不能为空" }, 400);

  const parsed = def.parse(text);
  if (parsed.error) return json({ error: parsed.error }, 400);

  await replaceTasks(env.DB, def.key, parsed.records ?? []);
  const rows = await loadTasks(env.DB, def.key);
  return json({ ok: true, taskCount: rows.length, text: def.serialize(rows) });
}

function normalizeWebhook(value: unknown): string | null {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:") return parsed.toString();
  // 只给本地假接收端留 http 口子，避免把 key 明文发到公网上。
  if (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
    return parsed.toString();
  }
  return null;
}

function dailySlotOf(raw: string): { minute: number; nextDay: boolean } {
  return snapToSlot(parseHHMM(raw) ?? parseHHMM(DEFAULT_DAILY_TIME)!);
}

async function readSettings(env: Env): Promise<Response> {
  const [webhook, dailyTime] = await Promise.all([
    getSetting(env.DB, WEBHOOK_KEY),
    getDailyTime(env.DB),
  ]);
  return json({
    webhook,
    configured: webhook !== "",
    dailyTime,
    dailyAt: hhmm(dailySlotOf(dailyTime).minute),
  });
}

async function saveSettings(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json(BAD_BODY, 400);

  const webhook = normalizeWebhook(body.webhook);
  if (webhook === null) return json({ error: "请填写合法的推送地址（https，本地调试可用 http://127.0.0.1）" }, 400);

  const rawDaily = typeof body.dailyTime === "string" ? body.dailyTime.trim() : "";
  const dailyTime = rawDaily === "" ? DEFAULT_DAILY_TIME : rawDaily;
  if (parseHHMM(dailyTime) === null) {
    return json({ error: "每日推送时间需要 4 位 HHMM（如 0930 表示 9 点半），留空则恢复 1000" }, 400);
  }

  await setSetting(env.DB, WEBHOOK_KEY, webhook);
  await setSetting(env.DB, DAILY_TIME_KEY, dailyTime);
  return json({ ok: true, webhook, dailyTime, dailyAt: hhmm(dailySlotOf(dailyTime).minute) });
}

async function runNow(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json(BAD_BODY, 400);

  const def = findScript(typeof body.id === "string" ? body.id : "");
  if (!def) return json({ error: "未知的提醒类型" }, 400);

  const result = await def.check(env);
  return json({ ok: true, id: def.id, name: def.name, ...result });
}

interface RunReport {
  id: string;
  name: string;
  sent: number;
  message: string;
}

// 去重锁的粒度由触发器决定：每日类推一次就锁一整天，88vip 只锁一个 30 分钟刻度，
// 这样后台 Cron 哪怕重复触发，同一格也只发一条；不同格的任务互不影响。
async function runOnce(
  def: ScriptDef,
  env: Env,
  at: Date,
  clock: BeijingClock,
  scope: "day" | "minute"
): Promise<RunReport> {
  const stamp =
    scope === "day"
      ? clock.yyyymmdd
      : `${clock.yyyymmdd}${String(clock.hour).padStart(2, "0")}${String(clock.minute).padStart(2, "0")}`;
  if (!(await claimSlot(env.DB, def.key, stamp))) {
    return { id: def.id, name: def.name, sent: 0, message: "本周期已执行，跳过重复推送" };
  }

  const result = await def.check(env, at);
  return { id: def.id, name: def.name, sent: result.sent, message: result.message };
}

// 后台只配一条 */30 * * * *（每小时的 00 分和 30 分），所以所有时刻都归到格上：
// 填的分钟不在格上就顺延到下一格。判定用的是 event.scheduledTime（计划触发的那一刻），
// 不是执行时的墙上时钟，触发晚了几秒也不会把整格错过。
async function runScheduled(env: Env, at: Date): Promise<RunReport[]> {
  await ensureSchema(env.DB);
  const clock = beijingClock(at);
  const reports: RunReport[] = [await runOnce(cycle, env, at, clock, "minute")];

  const slot = dailySlotOf(await getDailyTime(env.DB));
  if (minuteOfDay(clock) >= slot.minute) {
    // 23:31–23:59 顺延到次日 00:00，推的仍然是"昨天"那一批任务，日锁也按昨天占。
    const ownerAt = slot.nextDay ? new Date(at.getTime() - DAY_MS) : at;
    const dailyScriptsAt = beijingClock(ownerAt);
    for (const def of dailyScripts) reports.push(await runOnce(def, env, ownerAt, dailyScriptsAt, "day"));
  }
  return reports;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return assets(request, env);

    await ensureSchema(env.DB);
    if (url.pathname === "/api/meta" && request.method === "GET") {
      return json({ timezone: "Asia/Shanghai", slotMinutes: SLOT_MINUTES, scripts: scripts.map(describe) });
    }

    if (url.pathname === "/api/status" && request.method === "GET") {
      const [counts, webhook] = await Promise.all([countTasks(env.DB), getSetting(env.DB, WEBHOOK_KEY)]);
      return json({
        healthy: true,
        clock: beijingClock(),
        scripts: scripts.map((def) => ({ id: def.id, name: def.name, count: counts[def.key] ?? 0 })),
        webhookConfigured: webhook !== "",
      });
    }

    if (url.pathname === "/api/settings") {
      if (request.method === "GET") return readSettings(env);
      if (request.method === "POST") return saveSettings(request, env);
      return json({ error: "method_not_allowed" }, 405);
    }

    if (url.pathname === "/api/tasks") {
      if (request.method === "GET") {
        const def = findScript(url.searchParams.get("id") ?? "");
        return def ? readScript(def, env) : json({ error: "未知的提醒类型" }, 400);
      }
      if (request.method === "POST") return writeScript(request, env);
      return json({ error: "method_not_allowed" }, 405);
    }

    if (url.pathname === "/api/execute" && request.method === "POST") {
      return runNow(request, env);
    }

    return json({ error: "not_found" }, 404);
  },

  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    const reports = await runScheduled(env, new Date(event.scheduledTime));
    for (const report of reports) {
      console.log(`${event.cron} ${report.name}: ${report.message}`);
    }
  },
} satisfies ExportedHandler<Env>;
