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
