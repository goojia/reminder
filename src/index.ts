import {
  type Env,
  WEBHOOK_KEY,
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
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const data = await request.json<unknown>();
    // 数组也是 object，但它不可能是我们要的请求体，一并拒掉。
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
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

// 触发时不看具体时刻，直接按"今天"判断有没有要推的任务，命中就发。
// 判定用的是 event.scheduledTime（计划触发的那一刻）而不是执行时的墙上时钟，
// 触发晚几秒不影响"今天是哪天"的判断。
// 不设任何"每天只推一次"的限制：Cron 配几条就触发几次，每次都重新判断并推送。
async function runScheduled(env: Env, at: Date): Promise<RunReport[]> {
  await ensureSchema(env.DB);
  // 三类提醒互不依赖，并发跑；单个失败不影响其他类型，也不会让整次触发抛错。
  const settled = await Promise.allSettled(
    scripts.map(async (def): Promise<RunReport> => {
      const result = await def.check(env, at);
      return { id: def.id, name: def.name, sent: result.sent, message: result.message };
    })
  );

  return settled.map((outcome, index) => {
    const def = scripts[index];
    if (outcome.status === "fulfilled") return outcome.value;
    const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    return { id: def.id, name: def.name, sent: 0, message: `执行出错：${reason}` };
  });
}

type Handler = (request: Request, url: URL, env: Env) => Promise<Response> | Response;

// 路由表：一条路径对应一组「方法 → 处理函数」，找不到就是 404 / 405。
const ROUTES: Record<string, Partial<Record<string, Handler>>> = {
  "/api/meta": {
    GET: () => json({ timezone: "Asia/Shanghai", scripts: scripts.map(describe) }),
  },
  "/api/settings": {
    GET: (_request, _url, env) => readSettings(env),
    POST: (request, _url, env) => saveSettings(request, env),
  },
  "/api/tasks": {
    GET: (_request, url, env) => {
      const def = findScript(url.searchParams.get("id") ?? "");
      return def ? readScript(def, env) : json({ error: "未知的提醒类型" }, 400);
    },
    POST: (request, _url, env) => writeScript(request, env),
  },
  "/api/execute": {
    POST: (request, _url, env) => runNow(request, env),
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // 非 /api/ 的请求全部交给静态资源（index.html / app.js / styles.css）。
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    await ensureSchema(env.DB);

    const route = ROUTES[url.pathname];
    if (!route) return json({ error: "接口不存在" }, 404);
    const handler = route[request.method];
    if (!handler) return json({ error: "不支持的请求方法" }, 405);

    return handler(request, url, env);
  },

  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    const reports = await runScheduled(env, new Date(event.scheduledTime));
    for (const report of reports) {
      console.log(`${event.cron} ${report.name}: ${report.message}`);
    }
  },
} satisfies ExportedHandler<Env>;
