create table if not exists scheduled_tasks (
  id integer primary key autoincrement,
  script text not null,
  target_date text not null,
  message text not null,
  extra text,
  created_at text default (datetime('now'))
);

create index if not exists idx_script_date on scheduled_tasks(script, target_date);

create table if not exists app_settings (
  key text primary key,
  value text not null
);

-- 定时推送的去重记录：stamp 为北京时间 yyyymmdd，每类提醒每天占一次。
-- 每天只触发一次 Cron，这张表保证重复触发或手动补跑时当天不会重复推送。
-- 靠 (script, stamp) 主键 + insert or ignore 做原子占位，同时留下推送历史。
create table if not exists push_log (
  script text not null,
  stamp text not null,
  created_at text default (datetime('now')),
  primary key (script, stamp)
);
