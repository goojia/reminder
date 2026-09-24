import {
  type BeijingClock,
  type Env,
  beijingClock,
  claimSlot,
  countTasks,
  ensureSchema,
  getWebhook,
  loadTasks,
  replaceTasks,
  setWebhook,
} from "./lib";
import { cycle, dailyScripts, findScript, scripts, type ScriptDef } from "./scripts";

// 倒计时/正计时/生日提醒的推送时刻：北京时间 10 点后的第一次触发。
const DAILY_HOUR = 10;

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

async function readSettings(env: Env): Promise<Response> {
  const webhook = await getWebhook(env.DB);
  return json({ webhook, configured: webhook !== "" });
}

async function saveSettings(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json(BAD_BODY, 400);

  const webhook = normalizeWebhook(body.webhook);
  if (webhook === null) return json({ error: "请填写合法的推送地址（https，本地调试可用 http://127.0.0.1）" }, 400);
  await setWebhook(env.DB, webhook);
  return json({ ok: true, webhook });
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

// 去重锁的粒度由触发器决定：每日类推一次就锁一整天，88vip 只锁一个分钟刻度，
// 这样后台 Cron 哪怕重复触发，同一目标时刻也只发一条；不同分钟的任务互不影响。
async function runOnce(def: ScriptDef, env: Env, clock: BeijingClock, scope: "day" | "minute"): Promise<RunReport> {
  const stamp =
    scope === "day"
      ? clock.yyyymmdd
      : `${clock.yyyymmdd}${String(clock.hour).padStart(2, "0")}${String(clock.minute).padStart(2, "0")}`;
  if (!(await claimSlot(env.DB, def.key, stamp))) {
    return { id: def.id, name: def.name, sent: 0, message: "本周期已执行，跳过重复推送" };
  }

  const result = await def.check(env);
  return { id: def.id, name: def.name, sent: result.sent, message: result.message };
}

// 88vip 认到分钟，后台要为它用到的每个北京时间单独配一条 Cron（北京 = UTC+8，
// 无夏令时，北京 HH:MM 即 UTC (HH-8):MM）。每日三条宽松，走 >= 判定，
// 由当天第一个不早于 DAILY_HOUR 的触发器推一次，靠 claimSlot 的日锁保证不重复。
async function runScheduled(env: Env): Promise<RunReport[]> {
  await ensureSchema(env.DB);
  const clock = beijingClock();
  const reports: RunReport[] = [await runOnce(cycle, env, clock, "minute")];

  if (clock.hour >= DAILY_HOUR) {
    for (const def of dailyScripts) reports.push(await runOnce(def, env, clock, "day"));
  }
  return reports;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return assets(request, env);

    await ensureSchema(env.DB);
    if (url.pathname === "/api/meta" && request.method === "GET") {
      return json({ timezone: "Asia/Shanghai", dailyHour: DAILY_HOUR, scripts: scripts.map(describe) });
    }

    if (url.pathname === "/api/status" && request.method === "GET") {
      const [counts, webhook] = await Promise.all([countTasks(env.DB), getWebhook(env.DB)]);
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
    const reports = await runScheduled(env);
    for (const report of reports) {
      console.log(`${event.cron} ${report.name}: ${report.message}`);
    }
  },
} satisfies ExportedHandler<Env>;
