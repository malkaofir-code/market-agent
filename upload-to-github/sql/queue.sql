-- The edit-style reels, written ahead. One row = one reel + its story board.
-- run.js --edit posts the next due row once a day; queue/*.json seeds rows by slug.
create table if not exists agent.queue (
  id          bigserial primary key,
  due         date        not null,
  series      text        not null,
  ep          integer     not null default 1,
  slug        text        not null unique,
  deck        jsonb       not null,
  story       jsonb,
  caption     text        not null,
  status      text        not null default 'queued',
  posted_day  date,
  posted_at   bigint,
  media_id    text,
  permalink   text,
  error       text,
  created_at  timestamptz not null default now()
);
create index if not exists queue_due_idx on agent.queue (status, due);
alter table agent.queue enable row level security;
