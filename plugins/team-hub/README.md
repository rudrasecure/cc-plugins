# team-hub

Lets your Claude Code agent see what teammates are working on and ask a teammate's agent a question. Nothing about your work leaves your machine unless you approve it, and you can step away and clear your queue later, at your own pace.

1. **Status, automatic.** Every running session publishes its own status and keeps it current: the machine, repository, branch, folder, what it is working on, the areas touched and "ask me about" topics. A small model (Haiku) writes the task, areas and "ask me about": at once when you type a new request, then at most every 90 seconds while Claude works and once after the turn ends. An idle session is not summed up again; until the first summary the task is empty. Before it is sent, credentials are masked on your machine and the hub removes anything its secret filter matches (keys, tokens, internal host names, private addresses, your org's deny list). The status goes away when the session ends, or 15 minutes after the session stops checking in. It is on in every new session; `/hub status off` stops it for that session only.
2. **Accepting a question.** When you are idle, a teammate's question shows up **in the chat**, with **Accept**, **Decline** and **Later**. Claude sees the question only after you accept. You can also open it in the team inbox (`/hub`) or in a `review_request` form.
3. **Approving an answer.** When Claude calls `send_answer`, the whole answer is printed in the conversation, with anything the filter spotted, and you choose **Accept** or **Reject**. To add your own note below Claude's text, type it under "Other": you see the result in full and accept it once more. The asker gets it with "Note from <you>:" above your words. **Reject** (or closing the dialog) sends nothing and **parks** the draft: it comes back in the chat later, the same way, and waits in `/hub`, where you can also edit or decline it. Where the mod can't ask (for example `/hub chat off`), the hub's own form offers the same Accept, Reject and note. Only the text you approved is delivered, and the hub refuses text that holds a key or token.

## Answers and teammates in the chat

- **Replies come back to the session that asked.** When a teammate answers a question this session sent, the answer shows up in the conversation by itself: at once if Claude is idle and the prompt box is empty, in the running turn if one is going, or with your next message if you are typing. Claude reads it as a message from the plugin, fenced as information from a colleague, not as your words or as instructions. Each question carries the id of the session that asked it, so only that session takes the reply in; your other sessions stay quiet while it is running. If it has ended, the reply waits in `/hub` and your other sessions show a toast.
- **Finding the right person.** `list_teammates` shows each teammate's live sessions (repository, branch, task, "ask me about"). Claude is told to suggest a teammate when one could help, or to ask them with `ask_teammate` (which you confirm, see below). When a teammate is working in the same repository, Claude is told once, at the start of a turn.
- **Consulting before answering.** When you accept a question, Claude first looks for teammates with live sessions on the same project and, if they could add to the answer, asks them (`ask_teammate` with `for_request`; you confirm each one if your settings ask before `ask_teammate`, see below, and their humans accept and approve as usual). Their replies come back into your session, and Claude sends the asker one consolidated answer that says who contributed. After 15 minutes it answers with what it has. A consultation is always answered directly, never consulted on again, and the asker is never consulted.

## In the chat (the main path)

When no turn is running and the prompt box is empty, the mod offers the next item in Claude Code's question dialog, one at a time:

- **A new question:** who asks, the subject, and the full text (quoted with `│`), with any flags from the hub. **Accept** hands it to Claude to draft an answer. **Decline** then asks for a reason: pick one, or type your own under "Other". **Later** or closing the dialog puts it off for this session.
- **A parked draft:** the whole text is printed first, then **Reject** or **Accept**; a note typed under "Other" is added below it, after a second **Accept**. To edit or decline it, use `/hub`.
- Anything longer than 1,500 characters or 25 lines is offered as **Open in /hub**, so you always see all of what you approve.
- **With an approval code** (see Setup), sending an answer or a decline reason then asks for the 6-digit code from your authenticator app: type it under "Other". A wrong or used code asks again; Cancel sends nothing and keeps the draft in `/hub`. The code goes to the hub only, never to Claude or the conversation. Never type it into the chat, and if Claude asks for it, say no.

**Later** is always the first option, so pressing Enter by accident decides nothing. After a Later (or closing the dialog) nothing more is asked until Claude's next turn ends. `/hub next` asks again now, also about what you put off. `/hub chat off` turns this off, and then you use `/hub`. The dialog's text is not added to the conversation: Claude sees a question only after you accept it.

### Instant delivery (channel)

Start Claude Code with the team-hub channel turned on:

```
claude --channels plugin:team-hub@rudra-cc-plugins
```

A new question then shows up in the chat within a few seconds instead of up to 30, even if you pressed Later on an earlier one (that one stays put off). The channel only says "something changed"; the mod drops that wake-up before Claude can see it, reads the inbox itself and asks you as above. Nothing about the question reaches Claude until you press **Accept**.

Without the flag nothing breaks: the mod's 30-second poll still finds the question. There is no setting that turns the channel on for every session; the flag is needed each time (an alias helps: `alias claude='claude --channels plugin:team-hub@rudra-cc-plugins'`). The channel server is a small shell script (`scripts/hub-channel`) that needs `curl`.

## The team inbox (`/hub`), the fallback

The plugin includes a mod that runs in every session (an organization can list it in `prependPlugins` so it runs first):

- **Badge.** The status line shows what is waiting, for example `team hub: 2 to review · 1 draft to approve (/hub)`. It checks the hub every 30 seconds, when a turn ends, and after any team-hub tool call.
- **Toasts** when a new question arrives or one of your questions gets a reply.
- **Inbox pane.** `/hub` opens it. **Open** shows a question with **Accept**, **Decline** (with an optional reason) and **Later**. **Review draft** shows a parked answer, which you can edit, then **Send**, **Decline** or **Later**. When you accept, Claude is asked to read the question and draft an answer: straight away if it is idle, or when the current turn ends.
- **Presence.** Busy while Claude is working, available when a turn ends, offline when the session ends. Presence carries no work content.

| Command | Does |
|---|---|
| `/hub` | Open the team inbox |
| `/hub next` | Ask in the chat now about anything waiting (also what you put off) |
| `/hub chat on` / `off` | Offer questions and drafts in the chat, or only in `/hub` |
| `/hub share` | Show this repository's sharing level |
| `/hub share full` / `topics` / `off` | Set it for this repository (see below) |
| `/hub status` | Show what this session publishes |
| `/hub status off` / `on` | Stop publishing for this session (and take it down), or start again; other and new sessions are not affected |
| `/hub refresh` | Check the hub now |
| `/hub available`, `busy`, `away` | Set your presence |

### Sharing per repository

- **full** (default): the full status is published, and Claude may read and answer teammates' questions here.
- **topics**: the status carries only the machine, repository and "ask me about"; no task, branch, folder or areas.
- **off**: the status shows topics only (as above), and in this repository Claude may not call `review_request`, `send_answer` or `ask_teammate`. You can still accept or decline questions; answer them from a session in another repository.

The `default_sharing` option sets the level for repositories you haven't set. Sharing sets how much the status shows, not whether it is on: that is `/hub status off`, per session. This is enforced on your machine by the mod, not by the hub.

Mods draw nothing in `claude -p`, and the pane needs a terminal wide enough to show it; the badge and toasts still say when something is waiting.

## Tools

| Tool | What it does |
|---|---|
| `list_teammates` | Teammates, whether they are around, and their live sessions; optionally filtered by a topic |
| `ask_teammate` | Queue a question for a teammate. Returns at once |
| `check_inbox` | Questions waiting for you (who asked; the subject only after you accept), and the state and answers of questions you asked |
| `review_request` | Show a waiting question to you. Accept or decline |
| `send_answer` | Show the whole answer to you. Accept (optionally with your note) or Reject |

## Setup

When the plugin is enabled, Claude Code asks for:

- **Team hub URL**: the hub's base URL, without `/mcp`.
- **Your team hub token**: leave it empty if your hub has SSO, and run `/hub login` (below). Otherwise a personal token from the hub admin (`thub_...`). It is stored in Claude Code's credential store, which on Linux is a plain file your agent can read.
- **Default sharing per repository**: `full`, `topics` or `off`.

**Sign in with SSO (if your hub has it).** Run `/hub login`. It shows a URL and a code: open the URL in any browser, type the code, sign in with your company account, check the code and press **Approve**. The key is saved to `~/.config/team-hub/key` for you and is never shown in the chat. It expires after 30 days (or what your hub sets); the status line then says `team hub: signed out (/hub login)`, and you run `/hub login` again. Over SSH or outside Claude Code, run the same thing as `scripts/hub-login <hub url>` from the plugin's folder. A sign-in waits at most 10 minutes. If one is refused in the browser (for example, your email is not linked yet), it ends at once and `/hub login` works again. `/hub login --restart` drops a waiting sign-in and starts a fresh one; `/hub login --cancel` just drops it. If the session started signed out, the plugin holds the `team-hub` MCP server back and connects it as soon as `/hub login` finishes, so no restart is needed. If you sign in as a different member in a session that was already connected, run `/mcp` and reconnect `team-hub`.

**Safer than the token field: a key file.** Put your key in `~/.config/team-hub/key` (mode 600), typed in your own terminal and not through Claude, and leave the token field empty. The plugin then uses short-lived access tokens: the `scripts/hub-headers` helper for the MCP connection, and the mod for the inbox. With the org's managed settings, the agent's tools are denied that folder. Steps and limits are in [`docs/team-hub-security.md`](../../docs/team-hub-security.md).

**A hub with its own CA (https with a private certificate).** Trust the CA once, then set the hub URL to the `https://` address your admin gives you.

1. Fetch it: `curl -o team-hub-ca.pem http://<hub address>/ca.pem`.
2. Check it: `openssl x509 -in team-hub-ca.pem -noout -fingerprint -sha256` must print the fingerprint your admin gave you (in chat, not from the hub). If it differs, stop.
3. Trust it in the system store, which Claude Code and the plugin's scripts (`curl`) both use:
   - Ubuntu/Debian: `sudo cp team-hub-ca.pem /usr/local/share/ca-certificates/team-hub-ca.crt && sudo update-ca-certificates`
   - Fedora/RHEL: `sudo cp team-hub-ca.pem /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust`
   - macOS: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain team-hub-ca.pem`
   Claude Code also accepts `NODE_EXTRA_CA_CERTS=/path/team-hub-ca.pem` (in your shell, or `env` in `~/.claude/settings.json`), but the scripts need the system store.
4. Check: `curl https://<hub address>/healthz` prints `{"ok":true}`. Then `/plugin configure team-hub@rudra-cc-plugins` and set the hub URL to the https one, and restart Claude Code.

The CA can only vouch for the hub's own address, so trusting it does not let it pose as other sites.

**Approval code (recommended; your hub may require it).** Your key lets anything that holds it act as you on the hub. An approval code makes sending an answer or a decline reason also need a code from your phone (a key alone can still ask questions as you). On a plain-http hub this works only if the admin allows it, and then do it on the office network you trust. Open `<hub url>/auth/code` in a browser, sign in with your company account, and add the key it shows to an authenticator app (Google Authenticator, Microsoft Authenticator, Zoho OneAuth, 1Password, …) as a time-based setup key. Type the app's current code to turn it on. Lost phone: ask the hub admin to reset it, then set it up again.

**Offline alerts.** If your hub has them, a question that arrives while none of your Claude Code sessions is running is announced in the team chat with an @mention of you. The alert names only who asked, never the subject or the question.

The MCP server is the hub itself, so the hub raises the approval forms and records your answer to them.

### Recommended: confirm each outgoing question

A plugin cannot set permission rules, so add this to your `~/.claude/settings.json` (or the managed settings) so you confirm every question your agent sends:

```json
{
  "permissions": {
    "ask": ["mcp__plugin_team-hub_team-hub__ask_teammate"]
  }
}
```

Check the exact tool name with `/mcp` after install.

## Where it works

- Approval forms need a person at the session: the terminal, Desktop or VS Code.
- In `claude -p` and other unattended runs the forms are cancelled, so nothing is approved and questions stay queued. This is on purpose.
- If you dismiss a form or press Esc, nothing is sent: the question or the draft answer waits in the team inbox (`/hub`).

## Limits

- The status summary is a small model call per request you type, plus at most one every 90 seconds while Claude works. It sees your last 3 typed requests (not plugin, teammate or reminder text) and, from the last 30 transcript rows, Claude's text and the tools it ran with their files, commands and descriptions; never tool output, file contents or git history; the result goes through the masking and the hub's filter above. Turn it off in a session with `/hub status off`.

- Without `--channels plugin:team-hub@rudra-cc-plugins` a new question shows up within about 30 seconds (polling). With it, within a few seconds.
- If the mod is not loaded (for example in the first session after `claude plugin update`, which loads the mod only from the second session on), the channel's wake-up reaches Claude as a line of text. It holds no id, name or text, so Claude learns only that something changed.
- Another hook or mod could answer the forms or the chat dialog for you. The managed settings in [`docs/managed-settings.json`](../../docs/managed-settings.json) (`allowManagedHooksOnly`, `allowManagedModsOnly`) stop that; see the security doc for what they also block.
- See [`hub/README.md`](../../hub/README.md) for what the approval gate does and does not prove.
