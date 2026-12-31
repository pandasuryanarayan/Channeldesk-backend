-- ChannelDesk — Postgres schema
-- Run with: psql "$DATABASE_URL" -f schema.sql   (or: npm run migrate)

create table if not exists users (
  id            serial primary key,
  google_sub    text unique,
  email         text not null,
  name          text,
  avatar        text,
  created_at    timestamptz not null default now()
);

create table if not exists channels (
  id              serial primary key,
  user_id         integer not null references users(id) on delete cascade,
  platform        text not null check (platform in ('youtube', 'instagram', 'facebook')),
  platform_id     text not null,
  name            text not null,
  handle          text,
  avatar          text,
  access_token    text,          -- AES-256-GCM encrypted
  refresh_token   text,          -- AES-256-GCM encrypted
  token_expires_at timestamptz,
  followers       integer,
  connected_at    timestamptz not null default now(),
  last_synced_at  timestamptz,
  unique (user_id, platform, platform_id)
);

create table if not exists uploads (
  id                serial primary key,
  user_id           integer not null references users(id) on delete cascade,
  channel_id        integer references channels(id) on delete set null,
  title             text not null,
  description       text,
  format            text not null default 'video',   -- video | short | reel | post
  status            text not null default 'published' check (status in ('published', 'scheduled', 'draft')),
  publish_at        timestamptz,
  video_url         text,
  thumbnail_url     text,
  external_id       text,                            -- id on the platform
  views             bigint  not null default 0,
  likes             integer not null default 0,
  comments          integer not null default 0,
  saves             integer not null default 0,
  shares            integer not null default 0,
  watch_time_seconds bigint not null default 0,
  revenue_cents     bigint  not null default 0,      -- paise
  source            text not null default 'manual',  -- manual | api
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists uploads_channel_idx on uploads (channel_id);
create index if not exists uploads_publish_idx on uploads (user_id, publish_at desc);
create unique index if not exists uploads_external_idx on uploads (channel_id, external_id) where external_id is not null;

-- One row per channel per day — what the charts read.
create table if not exists metrics_daily (
  id                 serial primary key,
  channel_id         integer not null references channels(id) on delete cascade,
  day                date not null,
  views              bigint not null default 0,
  watch_time_seconds bigint not null default 0,
  revenue_cents      bigint not null default 0,
  reach              bigint not null default 0,
  profile_views      bigint not null default 0,
  engagements        bigint not null default 0,
  followers          integer,
  unique (channel_id, day)
);

-- Short-lived OAuth state values so a callback can be matched to its request.
create table if not exists oauth_states (
  state      text primary key,
  user_id    integer references users(id) on delete cascade,
  provider   text not null,
  created_at timestamptz not null default now()
);
