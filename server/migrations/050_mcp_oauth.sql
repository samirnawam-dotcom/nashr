-- Nashr's MCP connector: AI apps (Claude, ChatGPT, ...) act for a signed-in person, through OAuth 2.1 with PKCE.
-- Apps register themselves (dynamic client registration); the person approves each one in Nashr and can disconnect it.
create table oauth_clients (
  id text primary key,                       -- the client_id handed to the app
  name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null
);

-- One-time codes from the consent page: ten minutes, single use, bound to the app, the redirect and the PKCE challenge.
create table oauth_codes (
  code_hash text primary key,
  client_id text not null references oauth_clients(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  scope text not null,
  resource text,
  expires_at timestamptz not null,
  used_at timestamptz
);

-- A connection: one app for one person. Access tokens last an hour, refresh tokens 30 days and rotate on every use.
create table oauth_grants (
  id uuid primary key default gen_random_uuid(),
  client_id text not null references oauth_clients(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  scope text not null,                       -- 'read' or 'read act'
  access_hash text unique,
  access_expires_at timestamptz,
  refresh_hash text unique,
  refresh_expires_at timestamptz,
  created_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index oauth_grants_user on oauth_grants (user_id) where revoked_at is null;
