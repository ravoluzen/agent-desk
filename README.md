# agent-desk

A Claude Code mod: one pane listing your Claude Code sessions from the last 7 days on this computer. For each session it shows its status and live tool calls, and lets you leave notes, send messages to the agent, pin it to the top, and hold, approve or deny its decisions. A session waiting on your answer (a question with options, or a plan to approve) moves to the top and shows what it asked; a question you can answer from the desk too, when that session runs version 1.3.0 or later.

## Install

Paste this into any Claude Code session, in the desktop app, VS Code or the terminal:

```
Install the agent-desk Claude Code mod for me. In the shell, run these two commands. CLAUDE_CODE_EXECPATH is the claude program this session runs on, so they work even where claude is not on the PATH, as in the desktop app:

"${CLAUDE_CODE_EXECPATH:-claude}" plugin install agent-desk --marketplace ravoluzen/agent-desk
"${CLAUDE_CODE_EXECPATH:-claude}" plugin update agent-desk@agent-desk

If either one fails, show me its output and stop. Otherwise tell me the installed version, and that the desk loads in a new session, where /agent-desk opens it.
```

Or install it yourself. At the prompt of a terminal session:

```
/plugin install agent-desk --marketplace ravoluzen/agent-desk
```

Answer `y` to add the marketplace, then press Enter to pick the user scope.

From a shell:

```
claude plugin install agent-desk --marketplace ravoluzen/agent-desk
```

In the Claude desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `ravoluzen/agent-desk`, then Add plugin.

## Open it

Type `/agent-desk`. Where the app docks panes beside the chat (the desktop app, VS Code, the terminal's fullscreen layout), the desk opens itself.

## Limits

- Built and tested on macOS. On Windows the desk should work but is untested: Resume in Terminal is not offered (copy the resume command instead, a PowerShell line), and desktop-app titles rely on an unverified folder (`%APPDATA%\Claude`).
- Works in the Claude desktop app, VS Code / Cursor and the terminal. Mobile is untested.
- Hold works only for sessions that also run the desk.
- For an idle session with no status line, the desk asks Haiku for a one-line summary of where the work was left, from the end of its transcript. That runs on your Claude account.
