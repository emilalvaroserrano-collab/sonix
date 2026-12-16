# Sonix Skydive settings and permissions page: design

## Why

Today you change how Skydive behaves by restarting it with different flags or a different JSON
file. This covers the engines, the agents, how many run at once, browser-use, effort and the step
limit. What the agents may do without asking you can't be changed at all: the safety gate's rules
are fixed in code. A settings page lets you make these choices while the service runs. The change
takes effect from the next run.

## Goals

- **Page and file:** a Settings page next to the console, with a link in the console header. What
  you save is written to a settings file and survives a restart.
- **Engines:** choose the main engine from the providers that have a key. Each agent kind is either
  "same as main" or has its own engine.
- **Agents:**
  - turn each agent kind that this machine can run on or off;
  - set how many run at once (1–8);
  - allow browser-use, with its warning about unsandboxed Python.
- **Limits:**
  - the step limit, 1–200 (default 50);
  - the effort level: low, medium, high (the default), xhigh or max;
  - how long an approval waits before it counts as denied, 10–600 s (default 60).
- **Permissions:** each of the gate's "ask" groups can be set to **Allow**, **Ask** or **Block**:
  - risky commands, such as `sudo` and `rm -rf`;
  - text that looks like a secret (an API key, a token, a private key);
  - system key combinations;
  - holding a key for more than 10 s.

  The "block" rules are listed but locked:
  - `file:`, `javascript:` and other non-web URLs;
  - link-local and metadata addresses;
  - off-screen points;
  - unknown tools;
  - malformed input.
- **Save, reset and runs in progress:** Save applies from the next run and never changes a run in
  progress. Reset to defaults restores today's behaviour.

## Non-goals and anti-goals

- **No API keys in the page.** It shows which providers have one and names the environment variable
  for the rest. Keys never reach the browser.
- **The block rules stay locked.** Unlocking them would make the gate meaningless.
- **browser-use always asks first.** Its per-task start approval stays, whatever the permission
  settings say.
- **Not a remote admin panel.** The page has the console's access rules: localhost, the allowed
  origins, and the per-launch access token.
- **Anti-goal:** a saved value that silently does nothing. If a command-line flag pins a value, the
  page shows it locked and names the flag.

## Approaches considered

1. **Service-backed settings file, applied from the next run** (picked).
   - The service gains `GET /settings` and `PUT /settings`, validates what it receives, and writes a
     settings file.
   - Every run reads the current settings when it starts.
   - It needs no restart, and permissions can be live.
2. **A page that builds a config JSON to download, then restart with `--config`.**
   - It needs no service changes.
   - It does need a restart, and it can't express permissions without changing the gate anyway.
3. **A drawer inside the console page.**
   - It's the same backend as approach 1.
   - It crowds a page built for watching runs. A separate page linked from the header keeps both
     simple.

## How it works (decided)

- **Layering:** defaults, then the `--config` file, then the saved settings file, then command-line
  flags. A value set by a flag is reported as locked to that flag.
- **Settings file:** `$SKYDIVE_SETTINGS`, else `$XDG_CONFIG_HOME/sonix-skydive/settings.json`, else
  `~/.config/sonix-skydive/settings.json`. It is written atomically (a temporary file, then a
  rename) with mode 0600.
- **The gate:**
  - `classify` tags each "ask" verdict with its group: `risky_command`, `secret`, `system_keys` or
    `long_hold`.
  - A permissions policy maps a group to allow, ask or block. Block denies with the reason
    "blocked by your settings: …". Allow runs the action without a prompt.
  - The policy is applied in one place, so the desktop loop, the browser agents and Midscene all
    honour it.
- **Per run:** each run takes a snapshot of the settings when it starts. Agent kinds this machine
  can't run (no chromedriver, no Midscene) are shown as unavailable and can't be turned on.
- **Scripted mode:** the page works, but engine choice is shown as not applicable.

## Left to the builder

- **Layout and styling:** in keeping with the console.
- **Validation messages:** worded in the page's voice.
- **Field names:** the exact names in the HTTP payload.
