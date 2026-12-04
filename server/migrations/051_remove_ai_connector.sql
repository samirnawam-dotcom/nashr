-- The AI app connector (MCP) is removed at the owner's request: its tables go, and with them every connection already made.
drop table if exists oauth_grants;
drop table if exists oauth_codes;
drop table if exists oauth_clients;
