# team hub service

The shared service behind the `team-hub` plugin. It holds:

- **Members**: one per person, each with a personal bearer token (stored only as a sha256 hash).
- **Live sessions**: one row per running Claude Code session (machine, repository, branch, folder, task, areas, "ask me about", working or idle). Each passes the secret filter, which removes what it matches. A row is dropped when the session ends, when the member is disabled, or 15 minutes after its last check-in.
- **Request queue**: questions with sender, recipient, subject, body, state (`pending`, `accepted`, `declined`, `answered`, `expired`) and an expiry.
- **Approval records**: one row per approval form the hub raised. Each one is bound to one member, one request, one kind (`status`, `review`, `answer`) and the sha256 of the text shown. It is single-use and expires after 30 minutes.
- **Audit log**: append-only and hash-chained. It records who asked whom, who accepted or declined, and the exact answer text that was sent.

It speaks MCP over Streamable HTTP at `/mcp`, and a small REST API at `/api` for the team-hub mod's inbox pane. Clients on the 2026-07-28 protocol get approval forms as `input_required` results. 2025-era clients get them as elicitation requests on a session. Both run through the same tool code.

## How the gate works

```
A's agent ──ask_teammate──▶ hub: request pending
B's agent ──review_request──▶ hub raises form 1 (full question) ──▶ B's human: accept / decline
                               hub records approval, request accepted, question returned to B's agent
B's agent ──send_answer(draft)──▶ hub stores the draft, raises form 2 (exact text, filter flags)
                               B's human: send / replace text / decline
                               hub delivers the shown text or B's typed replacement, never the agent's retried argument
A's agent ──check_inbox──▶ answer, wrapped in <teammate_answer from="B">
```

If the answer form is closed or times out, the draft stays **parked**: the inbox lists it, and the member sends, edits or declines it later from the pane. The pane uses the same approvals as the forms: `…/start` mints a one-time approval for exactly the text it shows, `…/finish` spends it with the member's decision.

### REST API for the mod

Same bearer token as `/mcp` (or a short-lived access token from `/api/token`). Logic shared with the MCP tools in `src/gate.mjs`.

| Route | Does |
|---|---|
| `GET /api/inbox` | Waiting questions (subjects only), parked drafts, your questions' states, your status. Each of your questions carries the session that asked it, whether that session is running (`sessionLive`), and `forRequest` for a consultation. Marks nothing as read |
| `POST /api/presence` | `{availability}`: `available`, `busy`, `away` or `offline`. No work content |
| `POST /api/sessions/status` | `{session, host, repo, branch, folder, task, areas, ask_me_about, state}`: publish or refresh this session's status (at most 20 per member). Unchanged content only marks it live |
| `POST /api/sessions/end` | `{session}`: take it down |
| `GET /api/teammates?topic=` | Members you can reach, whether they are around, and their live sessions |
| `GET /api/requests/:id/result` | Sender only: the state of your question, and once answered the answer fenced for the model. Marks it read |
| `POST /api/status/start`, `/finish` | Old (0.5.x plugins): draft and approve a status |
| `POST /api/requests/:id/review/start`, `/finish` | Show a question; accept or decline it |
| `POST /api/requests/:id/answer/start`, `/finish` | Show a draft (the parked one by default); send it, the member's replacement, or decline |
| `POST /api/token` | Long-lived key only: returns `{token, expiresAt}`, a short-lived access token |
| `GET /api/mine` | Everything the hub stores about the caller |
| `GET /api/events?cursor=N&wait=S` | Long-poll (up to 55 s) for news for the caller: a question to them, or a result on one they sent. Answers only `{changed, cursor}`, no ids or text. No cursor: returns the current one. At most 8 open per member. Used by the plugin's channel server |

The gate is enforced in three places:

1. **Tool code.** Only the recipient can review or answer. An answer needs an accepted request. Form state is HMAC-signed and points to an approval row. That row must match the member, request and kind, and must be unused and unexpired.
2. **Database triggers.** A request can only become `answered` if a used, approved `answer` approval by the recipient exists, and its recorded sha256 equals the stored answer. Answered requests are frozen; the one change allowed is the retention purge emptying the answer once. The audit table refuses UPDATE and DELETE.
3. **One write path.** Forms and pane buttons both go through `gate.mjs`. `/mcp`, `/api` and `/healthz` are the only routes.

`npm test` exercises all of this end to end over HTTP, on both protocol eras and through the REST API, including a member clearing a queue of questions over several sittings. It covers forged state, swapped text, replay, another member's approval, wrong approval kind, unaccepted, expired, cancelled and declined forms, clients with no form support, and direct database writes.

### What the hub cannot prove

The hub sees the form *answer* that comes back over MCP. It cannot see a person clicking it. Anything that holds a member's token and speaks MCP can play the form-answering client for that member. That includes a script, or that member's own agent if it can read the token through a shell. So the gate stops:

- the asker, other members, and anyone without the token;
- B's agent going through Claude Code, because Claude Code shows forms to the person and the model cannot answer them;

but not code running as B with B's token. The inbox pane and the in-chat dialog approve over plain REST (`/api/.../start` then `/finish`), so such code does not even need to speak MCP: two HTTP calls with the token are enough. The hub and plugin narrow this: short-lived access tokens, a key file the agent's tools are denied, and managed settings that block other hooks and mods. See [`docs/team-hub-security.md`](../docs/team-hub-security.md). For sending, **approval codes** (below) close most of it: with one set up, the token alone cannot send an answer or a decline reason; that also needs the current code from the member's phone. Accepting a question, Reject and Later still work with the token alone, since they send nothing.

### Hardening

- **Secret filter.** Questions, statuses, drafts and the final answer after edits are refused if they hold a near-certain secret (keys, tokens, JWTs, connection strings with passwords). Softer matches are flagged only. A refusal uses nothing up.
- **Rate limits.** Per member and per client address; see the table below.
- **Retention.** Hourly: closed questions older than `HUB_BODY_RETENTION_DAYS` lose their text; metadata and the audit log stay. The audit log keeps a hash of each answer, not its text.
- **Prompt injection.** Inbound text is cleaned (control and hidden characters removed, and the member is told), flagged, and fenced in a `<teammate_question>` tag; fake wrapper, tool-call and system tags are escaped. See the red-team table in the security doc.

### SSO sign-in and who-can-ask-whom

- **SSO sign-in (any OpenID Connect provider).** A member runs `/hub login` in Claude Code (or `plugins/team-hub/scripts/hub-login <hub url>` in a terminal). It shows a URL and a code. In a browser they type the code, follow the link to their company sign-in, and press **Approve** on a page that shows their handle, the device's name and the code. The terminal then gets a key that expires (`HUB_SSO_KEY_DAYS`), written to `~/.config/team-hub/key`; it is never printed or shown to Claude. The hub checks the ID token's signature, issuer, audience, expiry and nonce, uses PKCE, state and a same-browser cookie, and refuses a cross-site form. An email maps to a member only after the admin links it (`admin email`); the first sign-in binds the provider's account id, so a second account with the same email is refused. A sign-in waits at most 10 minutes. One refused in the browser (no linked member, wrong domain, a token that fails the checks, or cancelled at the provider) ends at once: the terminal is told why and stops, so a fresh sign-in can start. Code in `src/sso.mjs`.
- **Scopes.** With `HUB_ASK_SCOPE=team`, a member can ask, and see the status of, only members who share a project team with them (`admin team`). To anyone else a handle outside their teams looks like one that does not exist. The default, `everyone`, is the old behaviour.

Set up SSO with the identity provider (Google Workspace, Microsoft Entra ID, Okta, Zoho and others): register a web application with redirect URI `<HUB_PUBLIC_URL>/auth/callback`, scopes `openid email profile`, and give the hub its issuer, client id and secret. Then link each member's email, let them sign in, and when everyone has, set `HUB_SSO_ONLY=1` so the admin-issued keys stop working.

| Route | |
|---|---|
| `POST /auth/device/start` | Terminal: starts a sign-in, returns `{device_code, user_code, verification_uri, interval, expires_in}` |
| `POST /auth/device/token` | Terminal: polls; `authorization_pending`, `slow_down`, `access_denied` (with an `error_description` that names no email), `expired_token`, or `{key, member, expiresAt}` once |
| `POST /auth/device/cancel` | Terminal: drops a waiting sign-in by its `device_code` (hub-login does this when stopped) |
| `GET /auth/device`, `POST /auth/device/verify` | Browser: type the code, go to the provider |
| `GET /auth/callback`, `POST /auth/approve` | Browser: back from the provider, confirm |

## Run it

Node 24 or newer (it uses the built-in `node:sqlite`).

```
npm ci
HUB_DB=/var/lib/team-hub/hub.db HUB_HOST=127.0.0.1 HUB_PORT=8787 npm start
```

Serve it over HTTPS: either set `HUB_TLS_CERT` and `HUB_TLS_KEY` (below, and "HTTPS on an office network"), or put it behind a TLS reverse proxy. The plugin's hub URL is the https base URL.

| Variable | Default | Meaning |
|---|---|---|
| `HUB_DB` | `./team-hub.db` | SQLite file |
| `HUB_HOST`, `HUB_PORT` | `127.0.0.1`, `8787` | Listen address |
| `HUB_SECRET` | random, stored in the DB | HMAC key for form state |
| `HUB_REQUEST_TTL_HOURS` | `24` | How long a question waits before it expires |
| `HUB_MAX_ASKS_PER_HOUR` | `20` | Per sender |
| `HUB_MAX_OPEN_PER_PAIR` | `5` | Open questions from one member to another |
| `HUB_MAX_APPROVALS_PER_HOUR` | `120` | Approvals one member can open |
| `HUB_MAX_REQUESTS_PER_MINUTE` | `240` | Requests per member |
| `HUB_MAX_AUTH_FAILURES` | `20` | Failed logins per client address in 10 minutes, then 429 |
| `HUB_ACCESS_TOKEN_MINUTES` | `60` | Life of an access token from `/api/token` |
| `HUB_REQUIRE_ACCESS_TOKENS` | off | If `1`, long-lived keys work only at `/api/token`. Turn on once every member uses a key file |
| `HUB_BODY_RETENTION_DAYS` | `30` | Message text kept this long after a question closes |
| `HUB_STATUS_RETENTION_DAYS` | `30` | A status not updated this long is removed |
| `HUB_DENY_TERMS` | empty | Comma-separated words the outbound filter flags (client names, internal hosts) |
| `HUB_ALLOWED_HOSTS` | empty (any) | If set, only these Host headers are served |
| `HUB_TRUST_PROXY` | off | If `1`, the client address for the per-address limits (and the sign-in page's "from") is the last entry of `X-Forwarded-For`. Only behind a proxy that sets it |
| `HUB_ASK_SCOPE` | `everyone` | `team`: members may ask only people who share a project team |
| `HUB_PUBLIC_URL` | empty | The hub's public base URL (as members reach it); SSO's redirect URI is this plus `/auth/callback` |
| `HUB_SSO_ISSUER` | empty | The provider's issuer URL. SSO is off until this, the client id and secret and `HUB_PUBLIC_URL` are set |
| `HUB_SSO_CLIENT_ID`, `HUB_SSO_CLIENT_SECRET` | empty | From registering the hub with the provider |
| `HUB_SSO_EMAIL_CLAIM` | `email` | The ID token claim holding the member's email (`preferred_username` for some Entra setups) |
| `HUB_SSO_ALLOWED_DOMAINS` | empty (any) | Comma-separated email domains that may sign in |
| `HUB_SSO_KEY_DAYS` | `30` | Life of a key from an SSO sign-in |
| `HUB_SSO_ONLY` | off | If `1`, admin-issued keys stop working: members must sign in |
| `HUB_TLS_CERT`, `HUB_TLS_KEY` | empty | PEM certificate chain and key: the hub serves https on `HUB_PORT`. Changed files are picked up within 10 minutes (renewals need no restart) |
| `HUB_CA_CERT` | empty | A private CA's certificate (PEM), served at `/ca.pem` so members can fetch it and check its fingerprint |
| `HUB_HTTP_PORT` | empty | With TLS on, also serve plain http on this port, only while members move to the https URL |
| `HUB_CODE_SETUP_OVER_HTTP` | off | If `1`, members may set up approval codes over plain http. The setup page then sends the code's secret unencrypted: anyone who can read the network at that moment can make that member's codes. Use only on a network you trust, and set codes up again once the hub has https |
| `HUB_REQUIRE_APPROVAL_CODE` | off | If `1`, every member needs an approval code to send an answer or a decline reason (see "Approval codes"). Off: only members who set one up |
| `HUB_ALERT_WEBHOOK` | empty | Team chat incoming webhook for offline alerts (a secret). Empty: no alerts |
| `HUB_ALERT_KIND` | `generic` | `discord`, `slack` or `generic` (`{"text": ...}`) |
| `HUB_ALERT_DELAY_SECONDS` | `60` | How long a question waits before its member may be alerted |
| `HUB_ALERT_OFFLINE_MINUTES` | `5` | A member is offline when none of their sessions called the hub for this long |

Requests with an `Origin` header are refused, so a web page cannot drive the hub from a member's browser. The SSO pages under `/auth/` are the exception: they accept only forms from the hub's own origin.

### Approval codes

A member's key lets anything that holds it call the hub as them. With an approval code, the steps that send the member's words to the asker need one more thing the key file does not have: the current 6-digit code from an authenticator app on the member's phone (RFC 6238, the standard kind).

- **What needs it:** `answer/finish` with `send`, and a decline (`review/finish` or `answer/finish`) that carries a reason. Accepting a question, Reject and Later do not: they send nothing. The same rules apply to the MCP forms, which get a code field.
- **Who needs it:** a member who has set one up, always. Everyone, with `HUB_REQUIRE_APPROVAL_CODE=1`. A member without one is then refused with a link to set it up.
- **Setting it up** happens only in a browser, after a fresh company sign-in, and only over https (the page shows the secret) unless `HUB_CODE_SETUP_OVER_HTTP=1`: `/auth/code`. Over plain http the key page warns the member that the key crosses the network unencrypted. The hub shows the key once and turns it on after the first right code. A key or bearer token can never set or change it. For a member without SSO, an admin can make one on the hub's machine: `admin code-set <handle>`. A lost phone: `admin code-reset <handle>`, then set it up again.
- **Each code works once**; the step right after is fine, so a member who sends twice within 30 seconds waits for the next code. A wrong code uses nothing up: the same approval works with the right code. After 5 wrong codes in 10 minutes the member waits 10 minutes; after 20 wrong codes since their last right one, the code is locked until they set it up again or an admin resets it, so a stolen key gets at most 20 guesses. The counts are in the database. The next right code tells the member how many wrong ones came before it. Wrong codes and set-ups are in the audit log; a sent answer's audit entry says `coded`.
- **REST:** the start calls answer `needsCode`; finish calls take `code`. A refusal is 409 with `reason`: `code_required`, `code_wrong`, `code_locked` or `code_setup`.
- **What it does not stop:** `ask_teammate` with the key alone (new questions as the member; the recipient still accepts); code running as the member that waits for them to type a code and races it, or a member who types their code where something else can read it. The plugin asks only in Claude Code's own dialog, which is not added to the conversation, and the agent is told never to ask for the code. The secret is stored in the hub's database, readable only by the hub's service user.

### Offline alerts

When a question waits for a member and none of their Claude Code sessions has called the hub for `HUB_ALERT_OFFLINE_MINUTES`, the hub posts to the team chat's incoming webhook and @mentions them: "<sender> sent you a question on the team hub. Open Claude Code and run /hub to see it." Never the subject or the question: those stay on the hub.

- Once per question, after `HUB_ALERT_DELAY_SECONDS`; a member who is online then is not alerted for it. At most one alert per member per 10 minutes (it counts the others). Questions older than 6 hours are not alerted.
- The member's chat id comes from `admin chat <handle> <id>`: a Discord user id (digits) or a Slack member id (`U…`). Without one the alert names them without a mention. Discord alerts allow only that one mention.
- Each alert is in the audit log (`alert.sent` or `alert.failed` with the HTTP status), never the webhook URL. A failed post never fails the question.

### HTTPS on an office network

A hub that only the office reaches can still have a normal, publicly trusted certificate:

1. Pick a name under a domain whose DNS has an API (for example `teamhub.example.com`), and add an **A record to the hub's private address**, DNS only (not proxied). Office machines then resolve it like any name; from outside it leads nowhere. The name and the private address become public; nothing else does.
2. Get a Let's Encrypt certificate with the **DNS-01 challenge**, so nothing has to be reachable from the internet. With certbot and the DNS provider's plugin (Cloudflare shown), and a token that can only edit DNS in that zone:
   ```
   sudo apt install certbot python3-certbot-dns-cloudflare
   sudo install -m 600 /dev/stdin /etc/letsencrypt/cloudflare.ini   # dns_cloudflare_api_token = ...
   sudo certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d teamhub.example.com
   ```
3. A deploy hook copies the files where the hub's user can read them (`/etc/letsencrypt/renewal-hooks/deploy/team-hub`):
   ```
   #!/bin/sh
   install -d -m 0750 -o root -g team-hub /etc/team-hub/tls
   install -m 0640 -o root -g team-hub /etc/letsencrypt/live/teamhub.example.com/fullchain.pem /etc/team-hub/tls/cert.pem
   install -m 0640 -o root -g team-hub /etc/letsencrypt/live/teamhub.example.com/privkey.pem /etc/team-hub/tls/key.pem
   ```
   certbot's timer renews it; the hub picks up the new files by itself.
4. In `hub.env`: `HUB_TLS_CERT`, `HUB_TLS_KEY`, `HUB_PORT` (the https port), `HUB_HTTP_PORT` (the old plain port, for the move-over), `HUB_PUBLIC_URL=https://teamhub.example.com:<port>`, and `HUB_ALLOWED_HOSTS=teamhub.example.com,<the old address>` (keep the old address listed until the move-over is done, or members still on it get 403). Add the new redirect URI (`HUB_PUBLIC_URL` + `/auth/callback`) at the SSO provider **before** changing `HUB_PUBLIC_URL`.
5. Members set the plugin's hub URL to the https one. Their keys keep working. When everyone has moved, remove `HUB_HTTP_PORT`.

### HTTPS with your own CA

With no public DNS name, a private CA on the hub's machine works too. Members then trust that CA once.

1. Make the CA and the hub's certificate (EC P-256). Give the CA a **name constraint** so it can only vouch for the hub's address and names: a member who trusts it is not trusting it for any other site.
   ```
   # ca.cnf [ext]: basicConstraints = critical, CA:TRUE, pathlen:0
   #               keyUsage = critical, keyCertSign, cRLSign
   #               nameConstraints = critical, permitted;IP:10.0.0.5/255.255.255.255, permitted;DNS:hubhost
   openssl ecparam -name prime256v1 -genkey -noout -out ca.key
   openssl req -new -x509 -key ca.key -days 3650 -subj "/CN=Team hub private CA" -config ca.cnf -extensions ext -out ca.pem
   # server.cnf [ext]: subjectAltName = IP:10.0.0.5, DNS:hubhost; extendedKeyUsage = serverAuth
   openssl ecparam -name prime256v1 -genkey -noout -out server.key
   openssl req -new -key server.key -subj "/CN=10.0.0.5" -out server.csr
   openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 825 -extfile server.cnf -extensions ext -out server.pem
   ```
   Keep `ca.key` on that machine only (root, mode 600). Renew `server.pem` before it expires; the hub picks it up by itself.
2. `hub.env`: `HUB_TLS_CERT`, `HUB_TLS_KEY`, `HUB_PORT` (https), `HUB_HTTP_PORT` (plain http, if you keep it), `HUB_CA_CERT=<ca.pem>`.
3. Members fetch `http://<hub>/ca.pem`, **check its SHA-256 fingerprint against the one the admin gave them another way** (`openssl x509 -in team-hub-ca.pem -noout -fingerprint -sha256`), and add it to their system's trusted certificates (see the plugin README). Then set the hub URL to `https://<hub>:<port>`.

### Replies to the asking session, consultations, notes

- **Routing.** The plugin sends `X-Team-Hub-Session: <session id>` on every REST call and `from_session` with `ask_teammate`. The hub stores the asking session on the question and keeps, in memory, when each session last called in (live for 2 minutes).
- **Consultations.** `ask_teammate` takes `for_request`: a question the caller accepted and has not answered. Never to its asker, never on a consultation. The consulted teammate's agent is told to answer directly; the reply tells the consulting agent to send one consolidated answer.
- **Notes.** `POST /api/requests/:id/answer/finish` takes `note`, and the `send_answer` form has a note field: the hub adds it below the approved text as "Note from <member>:". The form's choices are Accept (send) and Reject (send nothing; the draft is parked).

### Automatic status, replies, and the admin page

- **Statuses publish themselves**, one per session, through `scrub()` in `src/text.mjs`: whatever the secret filter would refuse or flag is replaced with `[removed]`, and the audit log records that it did (`session.started`, `session.status`, with a hash, not the text). The MCP tool `publish_status` is gone.
- **Replies**: the plugin reads `/api/requests/:id/result` for questions its own session sent and hands the answer to Claude.
- **Admin page** at `/admin`, served by the hub itself. Only members named in `HUB_ADMINS` can open it, and only after an SSO sign-in in the browser (`/admin/login`); a bearer token or key is never accepted there. It shows every member, their live sessions, and the newest 200 questions with their answers or decline reasons. It is read-only, has no script, and refreshes every 30 seconds. The sign-in cookie (`thub_admin`, path `/admin`) lasts 2 hours and lives in memory, so a hub restart signs the admin out. Each sign-in and refusal is in the audit log.

| `HUB_ADMINS` | empty | Comma-separated member handles who may open `/admin`. Empty: nobody |

## Admin

```
npm run admin -- add alice "Alice" [alice@example.com]    # prints the member's token once
npm run admin -- email alice alice@example.com   # link the email they sign in with
npm run admin -- team core add alice bob     # project teams, for HUB_ASK_SCOPE=team
npm run admin -- team core remove alice
npm run admin -- teams
npm run admin -- keys [alice]                   # SSO keys: device, created, expires
npm run admin -- revoke-keys alice              # end their SSO keys and access tokens
npm run admin -- rotate alice
npm run admin -- disable alice
npm run admin -- list
npm run admin -- audit --limit 100 [--member alice]
npm run admin -- verify-audit
npm run admin -- purge [bodyDays] [statusDays]
npm run admin -- export alice        # everything stored about a member
npm run admin -- code-reset alice    # remove alice's approval code (lost phone)
npm run admin -- code-set carol      # new approval code key, printed once (members without SSO)
npm run admin -- chat alice 123456789012345678   # chat id for offline alerts (- clears)
```

Rotating or disabling a member also revokes their access tokens and SSO keys. Changing a member's email unbinds their SSO account; the next sign-in binds again. An older database is upgraded when the hub opens it; back it up first with `sqlite3 hub.db ".backup hub.db.bak"` (a plain copy can miss data still in the WAL file).

## Not built yet

Passkeys (a touch or fingerprint in the browser) in place of approval codes.
