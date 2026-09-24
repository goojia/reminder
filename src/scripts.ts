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
  minuteOfDay,
  ok,
  parseHHMM,
  snapToSlot,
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

// 时刻用 4 位 HHMM 北京时间填写；不落在 :00 / :30 的会顺延到下一格（见 lib 的 snapToSlot）。
function parseCycleGroups(text: string): ParseResult {
  const lines = nonEmptyLines(text).map((l) => l.trim());
  if (lines.length % 2 !== 0) {
    return { error: "任务必须每两行为一组（第一行日期和时间，第二行三条消息）" };
  }

  const records: Record[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    const timeParts = lines[i].split(SEP);
    if (timeParts.length !== 4) {
      return { error: `时间行格式错误（需要 日期----时间1----时间2----时间3）: ${lines[i]}` };
    }
    const startDate = timeParts[0].trim();
    if (toUtcDay(startDate) === null) {
      return { error: `日期格式错误（需要8位有效数字）: ${startDate}` };
    }

    const messages = lines[i + 1].split(SEP);
    if (messages.length !== 3) {
      return { error: `消息行格式错误（需要 消息1----消息2----消息3）: ${lines[i + 1]}` };
    }

    for (let idx = 0; idx < 3; idx++) {
      const raw = timeParts[idx + 1].trim();
      if (parseHHMM(raw) === null) {
        return { error: `时间格式错误（需要4位 HHMM 北京时间，如 2200 表示 22:00）: ${raw}` };
      }
      records.push({
        target_date: startDate,
        message: messages[idx].trim(),
        extra: `${raw},${idx}`,
      });
    }
  }

  return { records };
}

function serializeCycle(rows: TaskRow[]): string {
  const order: string[] = [];
  const grouped = new Map<string, { times: Map<number, string>; messages: Map<number, string> }>();

  for (const row of rows) {
    const key = row.target_date;
    if (!grouped.has(key)) {
      grouped.set(key, { times: new Map(), messages: new Map() });
      order.push(key);
    }
    const [time = "", index = "0"] = (row.extra ?? "").split(",");
    const slot = Number.parseInt(index, 10);
    const group = grouped.get(key)!;
    group.times.set(slot, time);
    group.messages.set(slot, row.message);
  }

  const lines: string[] = [];
  for (const date of order) {
    const group = grouped.get(date)!;
    const time = (slot: number) => group.times.get(slot) ?? "0000";
    const msg = (slot: number) => group.messages.get(slot) ?? "";
    lines.push([date, time(0), time(1), time(2)].join(SEP));
    lines.push([msg(0), msg(1), msg(2)].join(SEP));
  }
  return lines.join("\n");
}

export const cycle: ScriptDef = {
  id: "cycle",
  key: "cycle_reminder",
  name: "88vip",
  icon: "🛒",
  tagline: "以起始日为第 1 天的三天循环，每天按指定时刻推送",
  format: [
    `每两行为一组，组与组之间不要留空行`,
    `第一行：起始日期 ---- 第1天时刻 ---- 第2天时刻 ---- 第3天时刻`,
    "第二行：第1天消息 ---- 第2天消息 ---- 第3天消息",
    "日期 8 位 YYYYMMDD，时刻是 4 位 HHMM 北京时间（2200 表示 22:00）",
    "推送只发生在每小时的 00 分和 30 分：填的分钟不在格上就顺延到下一格（0831→09:00，0801→08:30，2335→次日 00:00）",
    "后台只需要一条 Cron：*/30 * * * *",
  ],
  example: [
    `20260530${SEP}2200${SEP}1200${SEP}0000`,
    `88vip第一天(20:00:00至23:59:59)${SEP}88vip第二天(全天)${SEP}88vip第三天(0:00:00至中午10:00:00)`,
  ].join("\n"),
  parse: parseCycleGroups,
  serialize: serializeCycle,
  async check(env, now) {
    const clock = beijingClock(now);
    const rows = await loadTasks(env.DB, cycle.key);
    if (rows.length === 0) return ok("没有配置任何88vip任务");

    const matched: TaskRow[] = [];
    for (const row of rows) {
      const extraParts = (row.extra ?? "").split(",");
      if (extraParts.length !== 2) continue;

      const target = parseHHMM(extraParts[0].trim());
      const targetDayIndex = Number.parseInt(extraParts[1].trim(), 10);
      if (target === null || Number.isNaN(targetDayIndex)) continue;

      // 只在实际命中的那一格收单：填 0831 的在第 09:00 那格命中。
      const slot = snapToSlot(target);
      if (slot.minute !== minuteOfDay(clock)) continue;

      const daysDiff = diffInDays(row.target_date, clock.yyyymmdd);
      if (daysDiff === null) continue;
      // 23:31–23:59 顺延到了第二天 00:00，所属的循环天数要退回去。
      const ownDay = daysDiff - (slot.nextDay ? 1 : 0);
      if (ownDay < 0 || ownDay % 3 !== targetDayIndex) continue;
      matched.push(row);
    }

    return send(env, matched, {
      none: "当前时间没有需要发送的88vip提醒",
      done: (total) => `已发送 ${total} 条88vip提醒`,
    });
  },
};

export const scripts: ScriptDef[] = [countdown, countup, birthday, cycle];

// 三个每日类只关心"今天要不要推"，由 Worker 每天跑一次即可；
// cycle 精确到分钟，要靠与目标时刻一一对应的 Cron 触发。
export const dailyScripts: ScriptDef[] = [countdown, countup, birthday];

export function findScript(id: string): ScriptDef | undefined {
  return scripts.find((s) => s.id === id);
}
