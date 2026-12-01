# Nashr in Claude, ChatGPT and other AI apps (MCP connector)

Buyers, publishers and Nashr staff can use Nashr from an AI app that supports MCP connectors. The app works as the
person, with their access only, and never moves money.

**Connector address:** `https://nashr.pro/mcp`

## Connecting (for the person)

1. In the AI app, add a custom connector with the address above:
   - **Claude** (claude.ai or the desktop app): Settings → Connectors → Add custom connector.
   - **ChatGPT**: Settings → Connectors (developer mode) → Create, with the address above and OAuth.
   - **Claude Code**: `claude mcp add --transport http nashr https://nashr.pro/mcp`, then `/mcp` to sign in.
2. The app opens Nashr. Sign in as usual (staff with their authenticator code).
3. Nashr shows who is asking, as whom, and what it may do. Choose **Allow**. Turning off "Make everyday changes"
   gives a look-only connection.
4. To end it: Account → **AI apps** → **Disconnect**. Suspending a user or removing them from a team also ends it.

## What each role gets

| | Can look at | Everyday changes (if allowed) |
|---|---|---|
| Buyer | Media on sale, outlets, listings, Athena's bid advice and campaign planner, bids, bookings, campaigns, results, messages, documents, notifications | Booking messages, adding products to a campaign plan, contacting support, marking notifications read |
| Publisher | Requests waiting, bookings sold, products, dates, earnings, insights, messages, documents | Accepting or declining requests, reviewing creative, taking dates off sale, messages, support |
| Nashr staff | Overview, alerts, access requests, every booking, disputes, accounts, users, support, funds, emails | Approving or answering access requests, replying to support |

**Money never moves through an AI app.** Bids, purchases, offers, payments, proof approvals, counter offers, refunds,
releases and payouts come back as a link (`prepare_*` tools) to the page in Nashr where the person confirms.

## How it is built (for developers)

- `server/mcp/oauth.ts`: OAuth 2.1 authorization server. Discovery (`/.well-known/oauth-authorization-server`,
  `/.well-known/oauth-protected-resource`), dynamic client registration (`/oauth/register`), PKCE S256 only, one-time
  codes (10 minutes), access tokens (1 hour) and rotating refresh tokens (30 days), revocation. Tokens are stored hashed.
  The consent page is `web/src/Connect.tsx` (`/connect`).
- `server/mcp/mcp.ts`: the MCP endpoint, `POST /mcp` (Streamable HTTP, JSON responses, no server session).
  Protocol versions 2025-06-18, 2025-03-26 and 2024-11-05. 120 calls a minute per connection.
- `server/mcp/tools.ts`: the tools, by role. Each tool is a call to Nashr's own API, made inside the process as the
  person (a per-process secret header plus their token), so the API's own checks decide: role, team rights
  (pay / decide / manage), accepted terms, and "not yours looks like not found".
- `server/api/app.ts` `route()`: on an AI connection only the exact calls the tools make are allowed (`ALLOWED_CALLS`);
  changes need the `act` scope; money routes are not on the list at all. Staff "signed in as" a user cannot connect apps.
- Every change made through an app is in the audit log as `ai_app.action` (with the tool); connecting and disconnecting
  are `ai_app.connected` / `ai_app.disconnected`.
- Tests: `server/mcp/mcp.test.ts`.

## On the server

Nothing to set beyond `SITE_URL=https://nashr.pro` (already set): it is the OAuth issuer and the connector address.
If Cloudflare's Bot Fight Mode or a WAF rule challenges requests, allow `/mcp`, `/oauth/*` and `/.well-known/oauth-*`
so AI apps (which call from their own servers) are not blocked.
