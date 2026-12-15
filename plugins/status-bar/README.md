# status-bar

One line under the prompt, always on screen:

```
Opus 5.5 │ ⎇ main │ 5h ▰▰▱▱▱ 34% │ week ▰▰▰▰▰ 91% │ ctx ▰▰▱▱▱ 41% │ cpu ▰▱▱▱▱ 18% │ ram ▰▰▰▰▱ 75%
? for shortcuts
```

- **Model**: the session's model, as `/model` sets it.
- **Branch**: the git branch of the folder the session runs in, or `@<sha>` when detached. It updates right after Claude runs a git command.
- **5h** and **week**: how much of your plan's 5-hour and weekly limits is used. They show only on a Claude subscription, after the first answer.
- **ctx**: how full the context window is.
- **cpu** and **ram**: for the whole machine, read every 2 seconds. Linux and macOS.

Green is under 60%, yellow under 85%, red above. Under 110 columns the meters drop and only the numbers show; under 72 columns ctx, cpu and ram drop too. Claude Code's own hint line (`? for shortcuts`, `esc to interrupt`) stays, on the row below the bar.

Install it like the others (`/plugin install status-bar@rudra-cc-plugins`). `/statusbar off` hides it and gives the line back to Claude Code; `/statusbar on` brings it back. The choice is kept across sessions.

## License

[MIT](./LICENSE) © Rudra Secure
