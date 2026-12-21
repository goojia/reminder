# 提醒

一个部署在 Cloudflare Workers 上的定时提醒服务：用纯文本维护提醒事项，按北京时间定时推送到
企业微信群机器人。自带响应式网页（电脑 / 手机），只需要一个免费版 Cloudflare 账号。

支持三类提醒：**倒计时**、**正计时**、**农历生日**。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/goojia/reminder)

> 点这个按钮会引导你授权 GitHub、把仓库变成你自己账号下的 Worker，并接上 Workers Builds 做持续部署。
> 数据库也不用你准备：`wrangler.toml` 里刻意不写 `database_id`，首次部署时 wrangler 会在**你的**账号里
> 自动创建一条 D1 并绑定。全程在浏览器里完成，不需要本地环境，也不需要手动填任何 ID。

## 功能

| 页签 | 用途 | 触发时机 |
| --- | --- | --- |
| ⏰ 倒计时 | 目标日期前 N 天提醒，填 `0` 表示当天 | 「设置」里那个每日时刻（顺延到最近的 `:00` / `:30`） |
| ⏳ 正计时 | 从起始日往后数到第 N 天提醒 | 同上 |
| 🎂 生日提醒 | 只填农历月日，每年自动换算成公历 | 同上 |

- 一个全局推送地址 + 一个每日推送时刻，都在「设置」里填。
- 后台只需要一条 Cron（`*/30 * * * *`），所有提醒都靠它覆盖，不必为每个时刻单独配。
- 手机底部标签页、电脑左侧导航，跟随系统深色模式；地址栏带 `#页签`，刷新和收藏都能回到当前页。
- 每次推送前在 D1 里按「提醒类型 + 北京时间刻度」原子占位，同一刻度重复触发不会重复发消息。
- 推送内容按 UTF-8 字节自动分片（不超过企业微信 2048 字节上限），
  每片都校验 HTTP 状态码和返回体 `errcode`，失败原因显示在界面的执行日志里。

## 数据库不需要你准备

`wrangler.toml` 的 D1 绑定只声明 `binding` 和 `database_name`，**故意不写 `database_id`**。
缺了这个字段，wrangler 会在部署前自动在你的账号里创建这条 D1 并完成绑定，部署日志里会看到
`DB provisioned`。这样同一个仓库能被任何 Cloudflare 账号一键部署，也不会出现"指向别人数据库"的情况。

两点副作用，知道就好：

- 自动补建只创建、不写回配置文件，所以 `database_id` 会一直保持缺失，这是正常的。
- 想改成自己预先建好的库，把 `database_name` 换成你的库名即可；`wrangler d1 execute <库名> --remote`
  这类子命令按库名解析，不依赖 `database_id`（已实测）。

表结构本身也不用你管：Worker 冷启动时会按 `schema.sql` 自动补建。

## 部署后必做三件事

1. **填推送地址和每日推送时刻**：侧栏「设置」→ 粘贴企业微信群机器人的 Webhook，
   再填每日类（倒计时 / 正计时 / 生日）的推送时刻，默认 `1000` → 保存。
   Webhook 必须是 `https`，只有 `127.0.0.1` / `localhost` 允许 http 以便本地调试。
2. **加一条 Cron 触发器**：Workers 后台该 Worker 的 *Settings → Triggers → Add Cron Trigger*，
   表达式填 `*/30 * * * *`。就这一条，别的都不用配，理由见下面的说明。
3. **（强烈建议）套一层 Cloudflare Access**：本项目自身不做鉴权，知道 Worker 域名的人
   都能读写任务和推送地址。请在 Zero Trust 里给该域名加一个 Access 应用。
   `scheduled` 触发不走 HTTP，因此 Access 不会影响定时推送。

## 推送时刻怎么对齐：只配一条 */30

触发器每 30 分钟跳一次（每小时的 `:00` 和 `:30`），所以程序把所有填写的时刻都**向上顺延**到
最近的一格，不在格上的分钟既不报错也不会丢，只是晚一点发：

| 你填的北京时间 | 实际推送 | 说明 |
| --- | --- | --- |
| `2200` | 22:00 | 正好在格上 |
| `1200` | 12:00 | 同上 |
| `0000` | 00:00 | 同上 |
| `0929` | 09:30 | 顺延到下一格 |
| `0831` | 09:00 | 顺延到下一格（跨小时） |
| `2335` | 次日 00:00 | 顺延跨天；推的仍是前一天那一批任务 |

这样设计换来几点：

- 不用为每个时刻配一条 Cron，也不用心算 UTC 换算 —— `*/30 * * * *` 在 UTC 和北京
  都是整点/半点（北京 = UTC+8，整小时偏移），一条覆盖全部提醒。
- 判定用的是 `event.scheduledTime`（计划触发的那一刻）而不是执行时的墙上时钟，
  触发晚几秒不会把整格错过；就算某次触发彻底没来，同一格的后续判定仍然成立。
- 每日类的「补推」是顺延的自然结果：只要当天的日锁还没被占，之后每一格都会试着推一次。
- 每次推送前在 D1 里按「提醒类型 + 北京日期」原子占位，所以同一天重复触发只会发一条。
- Cloudflare 免费版每个账号最多 5 条 Cron（付费 25 条），本项目用 1 条。
- 时区处理不依赖运行环境：所有比对都先用
  `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })` 换算成北京日期和时分，
  所以 Cron 写 UTC 不影响判断，只决定"哪些时刻会被触发到"。

## 手动部署

```bash
npm install
npx wrangler login
npx wrangler deploy    # 首次部署会自动创建 reminder-db 这条 D1，数据表在首次请求时建好
```

部署完成后到后台加一条 `*/30 * * * *`（见上面那节），本项目不在 `wrangler.toml` 里声明定时器，
这样改触发频率不需要重新部署代码。

改了表结构之后可以显式迁移：

```bash
npm run d1:migrate          # 本地
npm run d1:migrate:remote   # 远程
```

### 从带「多日循环（88vip）」的旧版本升级

该提醒类型已被移除，代码不再读取它的数据，但 D1 里可能还留着旧记录。想彻底清掉可以执行：

```bash
npx wrangler d1 execute reminder-db --remote --command \
  "DELETE FROM scheduled_tasks WHERE script = 'cycle_reminder'; DELETE FROM push_log WHERE script = 'cycle_reminder';"
```

不执行也不影响使用，只是这两张表里会多出一些不会再被读取的行。

## 任务格式

字段统一用 `----` 分隔。保存时整体替换该页签原有内容；格式错误会返回具体行号和原因。
倒计时 / 正计时 / 生日提醒的推送时刻不写在任务里，统一在「设置」的「每日推送时间」配置。

**倒计时** — 一行一条

```
目标日期 ---- 提前天数 ---- 消息
20280714----2----后天是第34届夏季奥林匹克运动会
```

**正计时** — 起始日当天算第 0 天

```
起始日期 ---- 目标天数 ---- 消息
19111010----50000----今天是辛亥革命的第五万天
```

**生日提醒** — 农历日期填 8 位，只有月、日参与匹配

```
农历日期 ---- 提前天数 ---- 消息
19900930----3----小帅还有3天生日
```

## 本地开发

```bash
npm run dev            # http://localhost:8787，带 D1 本地模拟，无需连网
```

在本地模拟一次定时触发（wrangler 提供的调试端点）。判定用的是 `scheduledTime`，
所以这里传一个真实毫秒时间戳就能模拟任意时刻，例如模拟北京 22:00（= UTC 14:00）：

```bash
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?time=$(date -d '2026-09-24 14:00 UTC' +%s000)"
```

> 时刻只能通过 `?time=<毫秒>` 传。JSON body 里的 `scheduledTime`、ISO 字符串、秒级时间戳
> 都会被 wrangler 忽略，届时会按真实当前时间触发。

其余命令：`npm run check`（TypeScript 类型检查）、`npm run deploy`、`npm run tail`。

## 项目结构

Cloudflare Workers + Static Assets + D1，TypeScript 严格模式，前端是原生 ES 模块，没有构建步骤。

```
src/index.ts      HTTP 路由 + scheduled 入口
src/lib.ts        D1 读写、北京时钟、企业微信推送、去重占位
src/lunar.ts      农历 ↔ 公历换算（1900–2100）
src/scripts.ts    三类提醒的解析 / 回填 / 匹配规则
schema.sql        表结构（运行时自动补建，也可手动迁移）
public/           index.html / app.js / styles.css
```

## API

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/meta` | 提醒类型清单与格式说明 |
| GET | `/api/status` | 健康检查、北京当前时间、各类任务数、推送地址是否已配 |
| GET | `/api/tasks?id=<类型>` | 读取某类提醒，返回按格式排好的文本 |
| POST | `/api/tasks` | 保存某类提醒（整体替换），请求体 `{ id, text }` |
| POST | `/api/execute` | 立即执行一次（真实推送），请求体 `{ id }` |
| GET / POST | `/api/settings` | 读取 / 保存企业微信 Webhook 与每日推送时刻 |

## 免费额度

| 服务 | 免费版额度 | 本项目用量 |
| --- | --- | --- |
| Workers | 10 万次请求 / 天 | 每天 48 次 Cron 触发，其余是界面请求 |
| D1 | 5 GB 存储 | 几百行任务 |
| Cron 触发器 | 5 条 / 账号 | 1 条：`*/30 * * * *`（48 次/天） |

## 许可

[MIT](LICENSE)
