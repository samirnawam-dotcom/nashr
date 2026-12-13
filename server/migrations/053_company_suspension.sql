-- An account (company) suspended by Nashr's team: its people cannot sign in and its listings leave the directory; its records stay.
alter table companies add column if not exists suspended_at timestamptz;
alter table companies add column if not exists suspended_reason text;
