# 提醒

一个部署在 Cloudflare Workers 上的定时提醒服务：用纯文本维护提醒事项，按北京时间定时推送到
企业微信群机器人。自带响应式网页（电脑 / 手机），只需要一个免费版 Cloudflare 账号。

支持四类提醒：**倒计时**、**正计时**、**农历生日**、**多日循环（88vip）**。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/goojia/reminder)

> 点这个按钮会引导你授权 GitHub、把仓库变成你自己账号下的 Worker，并接上 Workers Builds 做持续部署。
> 数据库也不用你准备：`wrangler.toml` 里刻意不写 `database_id`，首次部署时 wrangler 会在**你的**账号里
> 自动创建一条 D1 并绑定。全程在浏览器里完成，不需要本地环境，也不需要手动填任何 ID。

## 功能

| 页签 | 用途 | 触发时机 |
| --- | --- | --- |
| ⏰ 倒计时 | 目标日期前 N 天提醒，填 `0` 表示当天 | 北京时间 10:00 之后的第一次触发 |
| ⏳ 正计时 | 从起始日往后数到第 N 天提醒 | 同上 |
| 🎂 生日提醒 | 只填农历月日，每年自动换算成公历 | 同上 |
| 🛒 88vip | 以起始日为第 1 天的三天循环，每天可指定不同时刻 | 按任务里写的 `HHMM` 精确到分钟匹配 |

- 一个全局推送地址，所有提醒共用，在「设置」里填写。
- 手机底部标签页、电脑左侧导航，跟随系统深色模式；地址栏带 `#页签`，刷新和收藏都能回到当前页。
- 每次推送前在 D1 里按「提醒类型 + 北京时间刻度」原子占位，同一时刻重复触发不会重复发消息。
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

1. **填推送地址**：侧栏「设置」→ 粘贴企业微信群机器人的 Webhook → 保存。
   必须是 `https`，只有 `127.0.0.1` / `localhost` 允许 http 以便本地调试。
2. **加 Cron 触发器**：Workers 后台该 Worker 的 *Settings → Triggers → Add Cron Trigger*。
   表达式按 **UTC** 书写，北京时间 = UTC + 8，见下面的换算表。
3. **（强烈建议）套一层 Cloudflare Access**：本项目自身不做鉴权，知道 Worker 域名的人
   都能读写任务和推送地址。请在 Zero Trust 里给该域名加一个 Access 应用。
   `scheduled` 触发不走 HTTP，因此 Access 不会影响定时推送。

## Cron 换算表

| 想推送的北京时间 | Cron 表达式（UTC） | 推送内容 |
| --- | --- | --- |
| 10:00 之后第一次触发 | `0 2 * * *` | 倒计时 / 正计时 / 生日提醒，每天一次 |
| 22:00 | `0 14 * * *` | 88vip 里填 `2200` 的任务（循环第 1 天） |
| 12:00 | `0 4 * * *` | 88vip 里填 `1200` 的任务（循环第 2 天） |
| 00:00 | `0 16 * * *` | 88vip 里填 `0000` 的任务（循环第 3 天） |

- 北京 00:00 对应 UTC 16:00，也就是 **UTC 日期的前一天**；不影响匹配，程序一律按北京时间判断该推哪条。
- 88vip 用到几个**不同分钟**就要配几条 Cron，缺配的时刻不会推送。上面这四条是免费版 5 条额度内的组合。
- Cloudflare 免费版每个账号最多 5 条 Cron（付费 25 条）。
- 时区处理不依赖运行环境：所有比对都先用
  `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })` 换算成北京日期和时分，
  所以 Cron 写 UTC 不影响判断，只决定"哪些时刻会被触发到"。

## 手动部署

```bash
npm install
npx wrangler login
npx wrangler deploy    # 首次部署会自动创建 reminder-db 这条 D1，数据表在首次请求时建好
```

部署完成后到后台加 Cron（见上面的换算表），本项目不在 `wrangler.toml` 里声明定时器，
这样改触发频率不需要重新部署代码。

改了表结构之后可以显式迁移：

```bash
npm run d1:migrate          # 本地
npm run d1:migrate:remote   # 远程
```

## 任务格式

字段统一用 `----` 分隔。保存时整体替换该页签原有内容；格式错误会返回具体行号和原因。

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

**88vip** — 每两行为一组，三个 slot 对应循环的第 1 / 2 / 3 天，时刻是 4 位 `HHMM` 北京时间

```
起始日期 ---- 第1天时刻 ---- 第2天时刻 ---- 第3天时刻
第1天消息 ---- 第2天消息 ---- 第3天消息

20260530----2200----1200----0000
88vip第一天(20:00:00至23:59:59)----88vip第二天(全天)----88vip第三天(0:00:00至中午10:00:00)
```

上面这组要正常推送，需要在后台配三条 Cron：`0 14 * * *`、`0 4 * * *`、`0 16 * * *`（见换算表）。

## 本地开发

```bash
npm run dev            # http://localhost:8787，带 D1 本地模拟，无需连网
```

在本地模拟一次定时触发（wrangler 提供的调试端点）：

```bash
curl -X POST http://localhost:8787/cdn-cgi/handler/scheduled \
  -H 'content-type: application/json' -d '{"cron":"0 2 * * *","scheduledTime":1}'
```

其余命令：`npm run check`（TypeScript 类型检查）、`npm run deploy`、`npm run tail`。

## 项目结构

Cloudflare Workers + Static Assets + D1，TypeScript 严格模式，前端是原生 ES 模块，没有构建步骤。

```
src/index.ts      HTTP 路由 + scheduled 入口
src/lib.ts        D1 读写、北京时钟、企业微信推送、去重占位
src/lunar.ts      农历 ↔ 公历换算（1900–2100）
src/scripts.ts    四类提醒的解析 / 回填 / 匹配规则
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
| GET / POST | `/api/settings` | 读取 / 保存企业微信 Webhook |

## 免费额度

| 服务 | 免费版额度 | 本项目用量 |
| --- | --- | --- |
| Workers | 10 万次请求 / 天 | 每次 Cron 触发 1 次，加上界面请求 |
| D1 | 5 GB 存储 | 几百行任务 |
| Cron 触发器 | 5 条 / 账号 | 常规 1 条 + 88vip 每个时刻 1 条（上面示例配置共 4 条） |

## 许可

[MIT](LICENSE)
