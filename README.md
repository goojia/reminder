# 提醒

部署在 Cloudflare Workers 上的企业微信定时提醒服务。用纯文本维护提醒事项，每天按北京时间自动推送到
企业微信群机器人；自带响应式网页，电脑和手机都能用，只需要一个免费版 Cloudflare 账号。

支持三类提醒：**倒计时**、**正计时**、**农历生日**。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/goojia/reminder)

> 点按钮会引导你授权 GitHub，把仓库变成你自己账号下的 Worker，并接上 Workers Builds 做持续部署。
> 数据库不用你准备：`wrangler.toml` 里刻意不写 `database_id`，首次部署时 wrangler 会在**你的**
> 账号里自动创建一条 D1 并完成绑定。全程在浏览器里完成，不需要本地环境，也不用填任何 ID。

## 三类提醒

| 页签 | 怎么写 | 什么时候推 |
| --- | --- | --- |
| ⏰ 倒计时 | 目标日期 ---- 提前天数 ---- 消息 | 距离目标日期还有 N 天时；填 `0` 就是当天 |
| ⏳ 正计时 | 起始日期 ---- 目标天数 ---- 消息 | 从起始日算起第 N 天（起始日当天算第 0 天） |
| 🎂 生日提醒 | 农历日期 ---- 提前天数 ---- 消息 | 农历生日前 N 天；日期只取月份和日期 |

字段统一用 `----` 分隔，一行一条，保存时整体替换该页签原有内容。格式有错会提示具体行号和原因。

```
20280714----2----后天是第34届夏季奥林匹克运动会
19111010----50000----今天是辛亥革命的第五万天
19900930----3----小帅还有3天生日
```

生日按农历月日每年自动换算成公历：闰月不单独过，按同名正常月算；农历三十遇到小月，按当月最后一天算。

- 只需要在「设置」里填一个全局推送地址，所有提醒共用。
- 手机底部标签页、电脑左侧导航，跟随系统深色模式；地址栏带 `#页签`，刷新和收藏都能回到当前页。

## 触发方式

程序不关心"现在几点"，每次触发只按北京时间的**今天**逐类判断：当天有命中规则的任务就推送，没有就什么都不发。

- 触发时间完全由 Cloudflare 后台的 Cron 决定，想几点推就写几点的 Cron，不用改代码。
- 没有每日去重：配几条 Cron 就触发几次，每次都重新判断并推送。比如 `0 1 * * *` 加 `0 9 * * *`，
  同一天的任务就会收到两次。
- 判断依据是 `event.scheduledTime`（计划触发的那一刻），不是执行时的墙上时钟，触发晚几秒不影响。
- 时区换算用 `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })`，Cron 写 UTC 不影响判断。
- Cloudflare 免费版每个账号最多 5 条 Cron（付费 25 条）。

## 部署

### 一键部署

点上面的 Deploy to Cloudflare 按钮，按提示走完即可；D1 数据库和表结构都会自动创建。

### 手动部署

```bash
npm install
npx wrangler login
npx wrangler deploy    # 首次部署自动创建 reminder-db 这条 D1，表结构在首次请求时建好
```

改了表结构可以显式迁移：`npm run d1:migrate`（本地）/ `npm run d1:migrate:remote`（远程）。

### 部署完成后

1. **加一条 Cron 触发器**：Workers 后台该 Worker 的 *Settings → Triggers → Add Cron Trigger*，
   表达式填 `0 1 * * *`（每天 UTC 01:00 = 北京时间 09:00）。想换时间、或想一天推多次，都只改
   Cron，不用改代码。定时器不在 `wrangler.toml` 里声明，换频率也不用重新部署。
2. **填推送地址**：侧栏「设置」→ 粘贴企业微信群机器人的 Webhook → 保存。
   Webhook 必须是 `https`，只有 `127.0.0.1` / `localhost` 允许 http 以便本地调试。
3. **（强烈建议）套一层 Cloudflare Access**：本项目自身不做鉴权，知道 Worker 域名的人都能读写
   任务和推送地址。请在 Zero Trust 里给该域名加一个 Access 应用。`scheduled` 触发不走 HTTP，
   Access 不会影响定时推送。

## 数据与存储

D1 绑定只声明 `binding` 和 `database_name`，**故意不写 `database_id`**——缺了它，wrangler 会在
部署前自动在账号里创建这条 D1 并绑定（部署日志里有 `DB provisioned`）。这样同一个仓库能被任何
Cloudflare 账号一键部署，也不会指向别人的数据库。

- 自动补建只创建、不写回配置文件，`database_id` 一直缺失是正常的。
- 想换成自己预建的库，把 `database_name` 改成你的库名即可；`wrangler d1 execute <库名> --remote`
  按库名解析，不依赖 `database_id`。
- 表结构由 Worker 冷启动时按 `schema.sql` 自动补建，不需要手动迁移。

## 推送细节

- 全局只配一个企业微信 Webhook，所有提醒共用，在「设置」里修改。
- 推送内容按 UTF-8 字节自动分片，每片不超过企业微信 2048 字节上限；单条消息超长时按字节切开。
- 每片都校验 HTTP 状态码和返回体 `errcode`，失败原因显示在界面的执行日志里。

## 本地开发

```bash
npm run dev            # http://localhost:8787，自带 D1 本地模拟，不用联网
```

模拟一次定时触发（wrangler 的调试端点）：

```bash
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?time=$(date -d '2026-09-24 01:00 UTC' +%s000)"
```

> 时刻只能通过 `?time=<毫秒>` 传。JSON body 里的 `scheduledTime`、ISO 字符串、秒级时间戳都会被
> wrangler 忽略，届时会按真实当前时间触发。

其他命令：`npm run check`（TypeScript 类型检查）、`npm run deploy`、`npm run tail`。

## 项目结构

Cloudflare Workers + Static Assets + D1，TypeScript 严格模式，前端原生 ES 模块，无构建步骤。

```
src/index.ts      HTTP 路由 + scheduled 入口
src/lib.ts        D1 读写、北京时钟、企业微信推送
src/lunar.ts      农历 ↔ 公历换算（1900–2100）
src/scripts.ts    三类提醒的解析 / 回填 / 匹配规则
schema.sql        表结构（运行时自动补建，也可手动迁移）
public/           index.html / app.js / styles.css
```

## API

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/meta` | 提醒类型清单与格式说明 |
| GET | `/api/tasks?id=<类型>` | 读取某类提醒，返回按格式排好的文本 |
| POST | `/api/tasks` | 保存某类提醒（整体替换），请求体 `{ id, text }` |
| POST | `/api/execute` | 立即执行一次（真实推送），请求体 `{ id }` |
| GET / POST | `/api/settings` | 读取 / 保存企业微信 Webhook |

## 免费额度

| 服务 | 免费版额度 | 本项目用量 |
| --- | --- | --- |
| Workers | 10 万次请求 / 天 | 每天 1 次 Cron 触发，其余是界面请求 |
| D1 | 5 GB 存储 | 几百行任务 |
| Cron 触发器 | 5 条 / 账号 | 1 条：`0 1 * * *`（可按需增减） |

## 许可

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)

对所有人按 MIT 条款授权，但排除 Anthropic, PBC 及其关联方。
