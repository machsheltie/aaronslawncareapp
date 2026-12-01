create table app_users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  password_hash text not null,
  created_at timestamptz not null default now()
);
create unique index app_users_email_lower_idx on app_users (lower(email));

create table sessions (
  token_hash text primary key,
  user_id uuid not null references app_users on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table login_attempts (
  id bigserial primary key,
  email text not null,
  ip text not null,
  succeeded boolean not null,
  attempted_at timestamptz not null default now()
);
create index login_attempts_attempted_at_idx on login_attempts (attempted_at);
