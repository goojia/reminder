import {
  type CheckResult,
  type Env,
  type TaskRow,
  WEBHOOK_KEY,
  beijingClock,
  dayDiff,
  deliver,
  diffInDays,
  getSetting,
  loadTasks,
  ok,
  toUtcDay,
} from "./lib";
import { lunarToSolarDay } from "./lunar";

export interface Record {
  target_date: string;
  message: string;
  extra: string;
}

export type ParseResult = { records: Record[]; error?: undefined } | { error: string; records?: undefined };

export interface ScriptDef {
  id: string;
  key: string;
  name: string;
  icon: string;
  tagline: string;
  format: string[];
  example: string;
  parse(text: string): ParseResult;
  serialize(rows: TaskRow[]): string;
  check(env: Env, now?: Date): Promise<CheckResult>;
}

const SEP = "----";

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

function parseTripletLines(text: string, dateLabel: string, daysLabel: string): ParseResult {
  const lines = nonEmptyLines(text);
  const records: Record[] = [];

  for (const line of lines) {
    const parts = line.split(SEP);
    if (parts.length < 3) {
      return { error: `格式错误（需要 日期----${daysLabel}----消息）: ${line}` };
    }
    const dateStr = parts[0].trim();
    const daysStr = parts[1].trim();
    const message = parts.slice(2).join(SEP).trim();

    if (toUtcDay(dateStr) === null) {
      return { error: `${dateLabel}格式错误，需要8位有效数字: ${dateStr}` };
    }
    const days = Number.parseInt(daysStr, 10);
    if (Number.isNaN(days) || days < 0) {
      return { error: `${daysLabel}必须是正整数或0: ${daysStr}` };
    }

    records.push({ target_date: dateStr, message, extra: String(days) });
  }

  return { records };
}

function serializeTriplet(rows: TaskRow[]): string {
  return rows.map((r) => `${r.target_date}${SEP}${r.extra ?? ""}${SEP}${r.message}`).join("\n");
}

function matchByDayOffset(rows: TaskRow[], signedDiff: (row: TaskRow) => number | null): TaskRow[] {
  const matched: TaskRow[] = [];
  for (const row of rows) {
    const target = Number.parseInt(row.extra ?? "", 10);
    if (Number.isNaN(target)) continue;
    if (signedDiff(row) === target) matched.push(row);
  }
  return matched;
}

function todayYmd(now?: Date): string {
  return beijingClock(now).yyyymmdd;
}

export const MISSING_WEBHOOK = "尚未配置推送地址，请先在「设置」里填写企业微信 Webhook";

async function send(
  env: Env,
  matched: TaskRow[],
  copy: { none: string; done: (total: number) => string }
): Promise<CheckResult> {
  if (matched.length === 0) return ok(copy.none);

  const webhook = await getSetting(env.DB, WEBHOOK_KEY);
  if (!webhook) return { sent: 0, message: MISSING_WEBHOOK };

  const result = await deliver(matched, webhook);
  if (result.sent === result.total) return { sent: result.sent, message: copy.done(result.sent) };

  const detail = result.errors.join("；") || "未知原因";
  if (result.sent === 0) return { sent: 0, message: `推送失败：${detail}` };
  return { sent: result.sent, message: `只推送成功 ${result.sent}/${result.total} 条：${detail}` };
}

const countdown: ScriptDef = {
  id: "countdown",
  key: "countdown_bot",
  name: "倒计时",
  icon: "⏰",
  tagline: "目标日期前 N 天推送，到期日填 0",
  format: [
    `一行一个任务，字段用 ${SEP} 分隔`,
    `目标日期 ---- 提前天数 ---- 消息`,
    "日期为 8 位数字 YYYYMMDD；提前天数 0 表示当天提醒",
    "消息里还可以包含 ---- ，会原样保留",
  ],
  example: `20280714${SEP}2${SEP}后天是第34届夏季奥林匹克运动会`,
  parse: (text) => parseTripletLines(text, "日期", "提前天数"),
  serialize: serializeTriplet,
  async check(env, now) {
    const today = todayYmd(now);
    const rows = await loadTasks(env.DB, countdown.key);
    if (rows.length === 0) return ok(`今天（${today}）没有需要提醒的任务`);

    const matched = matchByDayOffset(rows, (row) => diffInDays(today, row.target_date));
    return send(env, matched, {
      none: `今天（${today}）没有需要提醒的任务`,
      done: (total) => `已发送 ${total} 条提醒`,
    });
  },
};

const countup: ScriptDef = {
  id: "countup",
  key: "countup_bot",
  name: "正计时",
  icon: "⏳",
  tagline: "从起始日往后数到第 N 天时推送",
  format: [
    `一行一个任务，字段用 ${SEP} 分隔`,
    `起始日期 ---- 目标天数 ---- 消息`,
    "起始日期为 8 位数字 YYYYMMDD",
    "目标天数从起始日当天算作第 0 天",
  ],
  example: `19111010${SEP}50000${SEP}今天是辛亥革命的第五万天`,
  parse: (text) => parseTripletLines(text, "日期", "天数"),
  serialize: serializeTriplet,
  async check(env, now) {
    const today = todayYmd(now);
    const rows = await loadTasks(env.DB, countup.key);
    if (rows.length === 0) return ok("没有配置任何正计时任务");

    const matched = matchByDayOffset(rows, (row) => diffInDays(row.target_date, today));
    return send(env, matched, {
      none: "今天没有需要提醒的正计时任务",
      done: (total) => `已发送 ${total} 条正计时提醒`,
    });
  },
};

const birthday: ScriptDef = {
  id: "birthday",
  key: "lunar_birthday_bot",
  name: "生日提醒",
  icon: "🎂",
  tagline: "按农历月日匹配，每年自动换算成公历",
  format: [
    `一行一个任务，字段用 ${SEP} 分隔`,
    `农历日期 ---- 提前天数 ---- 消息`,
    "农历日期为 8 位数字，仅取月、日两位参与匹配",
    "提前天数 0 表示农历生日当天提醒",
  ],
  example: `19900930${SEP}3${SEP}小帅还有3天生日`,
  parse: (text) => parseTripletLines(text, "农历日期", "提前天数"),
  serialize: serializeTriplet,
  async check(env, now) {
    const clock = beijingClock(now);
    const rows = await loadTasks(env.DB, birthday.key);
    if (rows.length === 0) return ok("没有配置任何生日提醒");

    const today = toUtcDay(clock.yyyymmdd);
    if (today === null) return ok("今天没有需要提醒的生日");

    const matched: TaskRow[] = [];
    for (const row of rows) {
      const lunarMonth = Number.parseInt(row.target_date.slice(4, 6), 10);
      const lunarDay = Number.parseInt(row.target_date.slice(6, 8), 10);
      const alertDays = Number.parseInt(row.extra ?? "", 10);
      if (Number.isNaN(alertDays)) continue;

      let solar = lunarToSolarDay(clock.year, lunarMonth, lunarDay);
      if (solar === null) continue;
      if (dayDiff(today, solar) < 0) {
        solar = lunarToSolarDay(clock.year + 1, lunarMonth, lunarDay);
        if (solar === null) continue;
      }
      if (dayDiff(today, solar) === alertDays) matched.push(row);
    }

    return send(env, matched, {
      none: "今天没有需要提醒的生日",
      done: (total) => `已发送 ${total} 条生日提醒`,
    });
  },
};

export const scripts: ScriptDef[] = [countdown, countup, birthday];

export function findScript(id: string): ScriptDef | undefined {
  return scripts.find((s) => s.id === id);
}
