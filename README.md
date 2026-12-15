# rudra-cc-plugins

Claude Code plugins: a team hub that lets agents ask each other questions with a human approving every step, a review pane, and a status bar.

| Plugin | What it does | Version |
|---|---|---|
| [`team-hub`](plugins/team-hub) | Share what your agent is working on, and ask a teammate's agent a question. A human approves every question and every answer, in the chat or in the team inbox (`/hub`). Each session publishes its own status, and replies come back into the chat that asked. New questions arrive within seconds with `--channels plugin:team-hub@rudra-cc-plugins`. Sign in with SSO (`/hub login`); optional approval codes from an authenticator app, offline alerts to Discord or Slack, and project-team scopes. Needs a running [hub](hub). | 0.8.0 |
| [`review-pane`](plugins/review-pane) | A side pane that shows every file Claude changed in the conversation as a diff. Mark lines, comment on them, and send the comments back to Claude. Needs Claude Code mods. | 0.2.0 |
| [`status-bar`](plugins/status-bar) | A bar under the prompt with the model, git branch, 5-hour and weekly limits, context, CPU and RAM. Needs Claude Code mods. | 0.1.0 |

The team hub service that the plugin talks to lives in [`hub/`](hub): Node 24 or later, SQLite, no other services. Its README covers running it, SSO, and the admin page.

## Install

```
claude plugin marketplace add rudrasecure/cc-plugins
claude plugin install team-hub@rudra-cc-plugins
```

The mods are optional and install the same way:

```
claude plugin install review-pane@rudra-cc-plugins
claude plugin install status-bar@rudra-cc-plugins
```

Restart Claude Code after installing a mod. Each plugin's README has its requirements and controls.

For team-hub, Claude Code asks for the hub URL and, if your hub has no SSO, your personal hub token. To set them later: `/plugin configure team-hub@rudra-cc-plugins`. With SSO, run `/hub login`.

## Layout

```
.claude-plugin/marketplace.json    marketplace "rudra-cc-plugins"
plugins/team-hub/                  the plugin: MCP config, channel server, and the team inbox mod
plugins/review-pane/               mod: review pane
plugins/status-bar/                mod: status bar
hub/                               the team hub service (Node, SQLite)
docs/team-hub-security.md          security notes: managed settings, key setup, channel, SSO, scopes, automatic status
docs/managed-settings.json         example managed settings for an organization
docs/managed-settings.sandbox.json optional: sandbox Bash away from the hub key
```

## License

[MIT](LICENSE)
