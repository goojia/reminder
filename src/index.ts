import {
  type Env,
  WEBHOOK_KEY,
  beijingClock,
  countTasks,
  ensureSchema,
  getSetting,
  loadTasks,
  replaceTasks,
  setSetting,
} from "./lib";
import { findScript, scripts, type ScriptDef } from "./scripts";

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
  const webhook = await getSetting(env.DB, WEBHOOK_KEY);
  return json({ webhook, configured: webhook !== "" });
}

async function saveSettings(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json(BAD_BODY, 400);

  const webhook = normalizeWebhook(body.webhook);
  if (webhook === null) return json({ error: "请填写合法的推送地址（https，本地调试可用 http://127.0.0.1）" }, 400);

  await setSetting(env.DB, WEBHOOK_KEY, webhook);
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

// 不设任何"每天只推一次"的限制：每次触发都按当天重新判断，命中就发。
// 触发几次就发几次，所以 Cron 配成一天一条、还是一天多条，都由后台决定。
async function runOnce(def: ScriptDef, env: Env, at: Date): Promise<RunReport> {
  const result = await def.check(env, at);
  return { id: def.id, name: def.name, sent: result.sent, message: result.message };
}

// 触发时不看具体时刻，直接按"今天"判断有没有要推的任务，命中就发。
// 判定用的是 event.scheduledTime（计划触发的那一刻）而不是执行时的墙上时钟，
// 触发晚几秒不影响"今天是哪天"的判断。
async function runScheduled(env: Env, at: Date): Promise<RunReport[]> {
  await ensureSchema(env.DB);
  const reports: RunReport[] = [];
  for (const def of scripts) reports.push(await runOnce(def, env, at));
  return reports;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return assets(request, env);

    await ensureSchema(env.DB);
    if (url.pathname === "/api/meta" && request.method === "GET") {
      return json({ timezone: "Asia/Shanghai", scripts: scripts.map(describe) });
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
