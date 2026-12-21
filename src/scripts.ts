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
import { lunarMonthDays, lunarToSolarDay } from "./lunar";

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

// 把一行拆成「日期----天数----消息」。消息里允许再出现 ----，所以只切前两段。
function splitTriplet(line: string): { dateStr: string; daysStr: string; message: string } | null {
  const parts = line.split(SEP);
  if (parts.length < 3) return null;
  return {
    dateStr: parts[0].trim(),
    daysStr: parts[1].trim(),
    message: parts.slice(2).join(SEP).trim(),
  };
}

function parseTripletLines(
  text: string,
  daysLabel: string,
  validateDate: (dateStr: string) => string | null
): ParseResult {
  const records: Record[] = [];

  // 行号按原文的真实行号算（空行也占一行），方便对着文本区修改。
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const where = `第 ${i + 1} 行：`;
    const parts = splitTriplet(line);
    if (!parts) {
      return { error: `${where}格式错误（需要 日期----${daysLabel}----消息）: ${line}` };
    }
    const { dateStr, daysStr, message } = parts;

    const dateError = validateDate(dateStr);
    if (dateError) return { error: `${where}${dateError}: ${dateStr}` };

    if (!/^\d+$/.test(daysStr)) {
      return { error: `${where}${daysLabel}必须是正整数或0: ${daysStr}` };
    }

    if (!message) {
      return { error: `${where}消息不能为空: ${line}` };
    }

    records.push({ target_date: dateStr, message, extra: String(Number.parseInt(daysStr, 10)) });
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

const MISSING_WEBHOOK = "尚未配置推送地址，请先在「设置」里填写企业微信 Webhook";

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

function validateGregorian(dateStr: string): string | null {
  if (toUtcDay(dateStr) === null) return "日期格式错误，需要8位有效数字 YYYYMMDD";
  return null;
}

// 农历只取月、日参与匹配，年份那 4 位只是为了让输入格式统一，不参与计算。
// 这里校验的是「月日本身合法」，不能拿公历规则套（腊月三十在公历里可能是非法日期）。
function validateLunar(dateStr: string): string | null {
  if (!/^\d{8}$/.test(dateStr)) return "农历日期格式错误，需要8位数字 YYYYMMDD";
  const month = Number.parseInt(dateStr.slice(4, 6), 10);
  const day = Number.parseInt(dateStr.slice(6, 8), 10);
  if (month < 1 || month > 12) return "农历月份必须是 01–12";
  if (day < 1 || day > 30) return "农历日期必须是 01–30";
  return null;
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
  parse: (text) => parseTripletLines(text, "提前天数", validateGregorian),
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
  parse: (text) => parseTripletLines(text, "天数", validateGregorian),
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
    "农历日期填 8 位，只有月份和日期参与匹配",
    "提前天数 0 表示农历生日当天提醒",
    "闰月不单独过，按同名正常月算；农历三十在小月会自动按当月最后一天算",
  ],
  example: `19900930${SEP}3${SEP}小帅还有3天生日`,
  parse: (text) => parseTripletLines(text, "提前天数", validateLunar),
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

      const solar = nextBirthday(today, lunarMonth, lunarDay);
      if (solar === null) continue;
      if (dayDiff(today, solar) === alertDays) matched.push(row);
    }

    return send(env, matched, {
      none: "今天没有需要提醒的生日",
      done: (total) => `已发送 ${total} 条生日提醒`,
    });
  },
};

/**
 * 找出「今天之后（含今天）最近一次」这个农历月日对应的公历时间戳。
 *
 * 关键点：农历年和公历年不是同一条时间轴。春节前（公历 1 月）农历还属于上一年，
 * 直接用 clock.year 当农历年会整整错开一年。所以从「今天所在的农历年前后各一年」
 * 都试一遍，取第一个不早于今天的日期。
 */
function nextBirthday(todayMs: number, lunarMonth: number, lunarDay: number): number | null {
  // 用公历年粗略覆盖：生日只可能落在 [今天, 今天+366天] 内，
  // 对应农历年最多跨越两年，这里多试一年兜住边界。
  const baseYear = new Date(todayMs).getUTCFullYear();
  for (let year = baseYear - 1; year <= baseYear + 1; year++) {
    const day = clampLunarDay(year, lunarMonth, lunarDay);
    const solar = lunarToSolarDay(year, lunarMonth, day);
    if (solar === null) continue;
    if (solar >= todayMs) return solar;
  }
  return null;
}

// 农历三十遇到只有 29 天的小月时，按当月最后一天过生日（民俗惯例），
// 而不是直接跳过这一年。
function clampLunarDay(year: number, month: number, day: number): number {
  const max = lunarMonthDays(year, month);
  return day > max ? max : day;
}

export const scripts: ScriptDef[] = [countdown, countup, birthday];

export function findScript(id: string): ScriptDef | undefined {
  return scripts.find((s) => s.id === id);
}
