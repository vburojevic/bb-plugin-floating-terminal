Run real tabbed shells right next to any agent thread without leaving the conversation, and hide the window while long commands keep running.

## What you get

- **Tabbed PTY shells on every machine.** Open shells in the thread's worktree (**Here**), any project checkout on any connected machine, or a host's home directory. Drag to reorder tabs, double-click or press `F2` to rename, middle-click to close, and restart a shell in place without losing the tab or its name.
- **Built to work with the agent.** Use **Paste into terminal** from any chat message or selection to drop a command at the prompt without auto-running it. Select output in the terminal and click **Ask the agent** to insert fenced output straight into the thread composer.
- **Desktop window, phone sheet.** Drag, resize from any edge, maximize, or snap left, right, or bottom on desktop. Below bb's compact breakpoint, it switches to a safe-area sheet that tracks `visualViewport` above the software keyboard, adds touch scrolling with momentum, and includes an on-screen key bar with a Ctrl latch.
- **Native bb look and feel.** Derives xterm colors live from bb's theme tokens (including custom themes), streams I/O over bb's terminal WebSocket with RPC fallback, supports scrollback search (`Cmd/Ctrl+F`), and serves bundled Nerd Font symbols lazily for devices without a local Nerd Font.

## Shortcuts and settings

- Press `Ctrl+\`` to show or hide the window, and `Ctrl+Shift+\`` to open a shell in the current thread's worktree.
- Rebind command-palette actions in **Settings -> Keyboard**, and set the default font size or shortcut toggle under **Extensions -> Floating Terminal**.

## Requirements

Requires bb 0.49 or newer. Uses bb's built-in terminal sessions with no external accounts, keys, or separate services. Source and issues live at [GitHub](https://github.com/vburojevic/bb-plugin-floating-terminal).
