# ExtraBrain CLI

The ExtraBrain CLI is a small add-on for the [ExtraBrain](https://extrabrain.app) app on Mac and Windows. It lets you work with your ExtraBrain library by typing short commands in Terminal (Mac) or PowerShell (Windows) instead of clicking through the app. It is also handy for AI assistants and scripts that need to read from or add to your library.

To learn more about ExtraBrain itself, or to download the app, visit **[extrabrain.app](https://extrabrain.app)**.

> **Good to know:** The CLI is a companion to the app, not a replacement. **ExtraBrain must be open and running** on your computer whenever you use it. The CLI only talks to the app on your computer and does not send your data anywhere itself; it hands the app a short [usage summary](#usage-data) of each run, which the app forwards only while its data sharing setting is on. The app may still send excerpts to the AI provider you chose. You choose and order AI providers in the desktop app, in **Settings → AI Providers**. That is also where you add your own keys, a local model, or a hosted gateway. [Custom endpoint setup guide](https://extrabrain.app/help/providers/custom-openai-compatible-endpoint/)

## What you need

- A Mac (Apple Silicon or Intel), or a Windows 10 or 11 PC (Intel/AMD or ARM).
- The ExtraBrain app, installed and open, with **CLI access** turned on in Settings > Agent Skills. Get the app at [extrabrain.app](https://extrabrain.app).
- About two minutes. You do not need to install anything else (no Node, no Python), and no administrator password.

## Install

### Mac

1. Open the **Terminal** app. (Press `⌘ Space`, type "Terminal", and press Return.)
2. Copy the line below, paste it into Terminal, and press Return:

```sh
curl -fsSL https://raw.githubusercontent.com/ExtraBrainApp/ExtraBrain-cli/master/install.sh | bash
```

3. When it finishes, **close Terminal and open a new window**.
4. Check that it worked:

```sh
extrabrain --version
```

If you see a version number, you are done.

**If macOS blocks the program the first time:** this release is not yet signed by Apple, so macOS may ask for extra approval. Open **System Settings → Privacy & Security**, scroll down, and choose **Open Anyway** next to the message about `extrabrain`.

**If Terminal says "command not found":** close every Terminal window and open a new one. The installer adds the command to your shell setup, and that only takes effect in new windows.

### Windows

1. Open **PowerShell**. (Press the Windows key, type "PowerShell", and press Enter.)
2. Copy the line below, paste it into PowerShell, and press Enter:

```powershell
irm https://raw.githubusercontent.com/ExtraBrainApp/ExtraBrain-cli/master/install.ps1 | iex
```

3. When it finishes, **close PowerShell and open a new window**.
4. Check that it worked:

```powershell
extrabrain --version
```

If you see a version number, you are done.

The installer puts `extrabrain.exe` in `%LOCALAPPDATA%\ExtraBrain\bin` and adds that folder to your user `PATH`. It works for both Intel/AMD and ARM PCs and picks the right version automatically.

**If Windows shows "Windows protected your PC" or Microsoft Defender warns about the program:** this release is not yet signed by Microsoft, so Windows may ask for extra approval. Choose **More info → Run anyway**.

**If PowerShell says "'extrabrain' is not recognized":** close every PowerShell and Command Prompt window and open a new one. The installer adds the command to your `PATH`, and that only takes effect in new windows.

### Update

```sh
extrabrain update
```

The command downloads the latest release for your computer, checks it against the release's `SHA256SUMS`, and replaces the `extrabrain` executable you ran. It finishes before it returns and reports what happened, for example `Updated extrabrain from 0.1.11 to 0.1.12`. If anything fails (download, checksum, missing version, or no permission to replace the file), it says so with a non-zero exit code and leaves the installed CLI unchanged. Updating never happens automatically.

To only see whether a newer version exists, without changing anything:

```sh
extrabrain update --check
```

- **A specific version:** set `EXTRABRAIN_VERSION` to a release tag, such as `EXTRABRAIN_VERSION=v0.1.12 extrabrain update` on a Mac or `$env:EXTRABRAIN_VERSION = 'v0.1.12'; extrabrain update` in PowerShell. This also moves back to an older version.
- **Installed for all users on a Mac** (`/usr/local/bin`): run `sudo extrabrain update`.
- **Windows, version 0.1.11 or older:** `extrabrain update` in those versions reports success without installing anything. Rerun the install one-liner above once; later updates work with `extrabrain update`.

### Uninstall

On a Mac:

```sh
rm ~/.local/bin/extrabrain
```

On Windows, in PowerShell:

```powershell
Remove-Item "$env:LOCALAPPDATA\ExtraBrain\bin\extrabrain.exe"
```

To also remove the folder from your `PATH` on Windows:

```powershell
$dir = "$env:LOCALAPPDATA\ExtraBrain\bin"
$path = ([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_ -and $_ -ne $dir }) -join ';'
[Environment]::SetEnvironmentVariable('Path', $path, 'User')
```

This removes only the command. Your ExtraBrain app, documents, and settings are not touched.

## Try it

1. Open the ExtraBrain app and turn on **CLI access** in Settings > Agent Skills.
2. In Terminal (Mac) or PowerShell (Windows), run:

```sh
extrabrain capabilities
```

If it lists what your app supports, everything is connected. If not, the message tells you what to fix.

## What the CLI can do

The commands come in groups, and they work the same on Mac and Windows. Lists print as tables and single results as `key: value` lines. Add `--json` (for example `extrabrain --json documents list`) when a script or AI assistant needs machine-readable results. Run `extrabrain help documents` (or any other group) to see just those commands.

### 1. Documents: add files to your library

Put your own files into ExtraBrain so it can use them.

| Command | What it does |
| --- | --- |
| `extrabrain documents import -- report.pdf notes.md` | Adds files to your library. Works with `.txt`, `.md`, and `.pdf` files, up to 10 MB each and 20 files at a time. |
| `extrabrain documents import --recursive -- ./my-folder` | Adds everything inside a folder. |
| `extrabrain documents status <batch-id>` | Shows whether an import finished. |
| `extrabrain documents resume <resume-id>` | Picks up an interrupted import where it stopped. Files already added are skipped. |

Imports only ever add; they never delete anything already in the app. Importing the same file again is safe: a file that is already there with the same content and name counts as `unchanged` (`data.unchanged`, item `status: "unchanged"`) and the command still succeeds. The same content under another name is reported as a failed `DUPLICATE` item (exit `6`).

### 2. Document groups: keep files organized

Put related files together under one name, such as "Acme interview".

| Command | What it does |
| --- | --- |
| `extrabrain documents import --group "Acme interview" -- resume.pdf notes.md` | Adds files to a named group, creating it if needed. When the group already had documents, the result says so: `data.group` has `"created": false` and `existingDocumentCount`. |
| `extrabrain documents import --new-group "Acme interview" -- resume.pdf` | Like `--group`, but only for a new group: if a group with that name exists, nothing is imported (exit `5`, `GROUP_NAME_CONFLICT`). |
| `extrabrain documents import --group-id <group-id> -- another-note.md` | Adds more files to an existing group. |
| `extrabrain documents groups` | Lists your groups, with each group's `revision` and `memberCount`. |
| `extrabrain documents move --group "Second round" --force-latest <document-id>...` | Moves documents into another group (`--group-id <id>` also works), or out of any group with `--ungrouped`. They keep their IDs. Pass `--revision <n>` instead of `--force-latest` to move one document only if it has not changed. |
| `extrabrain documents groups delete --dry-run --force-latest <group-id>` | Shows what deleting a group would remove: its name, `revision`, `memberCount` and every document in it. Changes nothing. |
| `extrabrain documents groups delete --revision 3 <group-id>` | Deletes the group **and every document in it**, the same as Delete group in the app. There is no option to keep or move the documents, and it cannot be undone. |

Deleting a group needs the group's `revision` from the dry run, so a group that was renamed or gained or lost documents since you looked is not deleted (exit `5`, `GROUP_REVISION_CONFLICT`): look again and confirm before retrying. `--force-latest` instead of `--revision` deletes whatever the group holds at that moment. Repeating the same command with the same `--revision` is safe: it returns the first result with `"replayed": true` and the group's name in `displayName`. An older ExtraBrain app cannot name a group that is already deleted, so a replay from it has `"displayName": null` and `"nameUnknown": true`; it never shows the group ID as its name. The result lists `deletedDocumentIds` and a `cleanupState` of `not_required` (empty group), `complete`, `pending` or `failed`; the last two mean the app is still removing, or could not remove, stored files, while the documents themselves are already deleted. This command needs a newer ExtraBrain app; an older app fails with exit `8` (`UNSUPPORTED_CAPABILITY`): update the app.

A move changes all the listed documents or none of them. If the destination already has one of their files (the same content, or the same file name), nothing moves and the command fails with exit `5` (`DUPLICATE` or `NAME_CONFLICT`, with `error.details.existingDocumentId`); `--allow-same-name` accepts a repeated file name. Add `--dry-run` to see what would move. Repeating the same move returns the first result with `"replayed": true`. `documents move`, `--new-group` and the `created`/`unchanged` reports need a newer ExtraBrain app; `move` and `--new-group` fail with exit `8` on an older one.

### 3. Find and read documents

| Command | What it does |
| --- | --- |
| `extrabrain documents list` | Lists the documents in your library, 25 at a time. Add `--cursor <n>` from the previous page, or `--limit <n>` (up to 200). |
| `extrabrain documents search --limit 10 "release risks"` | Searches your documents for words or phrases. Shows 10 results unless you pass `--limit` (up to 20). |
| `extrabrain documents text --generation <n> <document-id>` | Prints the text ExtraBrain extracted from a document, 20,000 characters at a time (`--max-chars` up to 50,000). It tells you the command for the next part. Get the number from `indexGeneration` in `extrabrain --json documents list`. |

### 4. Change, export and delete documents

| Command | What it does |
| --- | --- |
| `extrabrain documents rename --revision 4 --name "Acme brief" <document-id>` | Changes the name you see in ExtraBrain. |
| `extrabrain documents replace --revision 4 <document-id> ./brief.md` | Replaces a document's file and text. The document keeps its ID, name and group, so prepared sessions that use it still work. If the new file cannot be read, the old version stays. |
| `extrabrain documents export --output ./copy.pdf <document-id>` | Saves an exact copy of the original file. It will not overwrite an existing file. |
| `extrabrain documents delete --revision 4 <document-id>` | Deletes one document. This cannot be undone, so use it deliberately. Add `--dry-run` first to see which document it would delete. |

### 5. Profiles: control how ExtraBrain behaves

Profiles are saved setups (a name, instructions, and quick actions) that shape how ExtraBrain assists you.

| Command | What it does |
| --- | --- |
| `extrabrain profiles list` | Shows all profiles. |
| `extrabrain profiles create --name "Research" --description "Evidence first" --prompt "Inspect the evidence"` | Makes a new profile. |
| `extrabrain profiles update custom <profile-id> --revision 7 --description "Evidence first"` | Edits a profile. |
| `extrabrain profiles delete custom <profile-id> --revision 7` | Deletes a custom profile. |
| `extrabrain profiles pin custom <profile-id>` | Makes a profile the active one. |
| `extrabrain profiles auto` | Lets ExtraBrain choose the profile automatically again. |
| `extrabrain profiles actions list system assistant` | Lists a profile's quick actions (you can also create, edit, reorder, and delete them). |

Commands that change or remove something that exists (`profiles update`, `profiles delete`, and `profiles actions update`, `delete` and `order`) need the `revision` you read with `profiles get` or `profiles actions list`, so they never overwrite a change made since. Pass `--force-latest` instead to apply the change to whatever the current revision is; the result then says so.

These commands need a recent version of the app. If a profiles command says it is unsupported, update ExtraBrain from [extrabrain.app](https://extrabrain.app). Some profile features are part of ExtraBrain Pro.

### 6. Sessions: look back at past meetings and interviews

Read-only access to what ExtraBrain recorded during your sessions. It never changes anything.

| Command | What it does |
| --- | --- |
| `extrabrain sessions list` | Lists your sessions, most recently active first. |
| `extrabrain sessions search "release risks"` | Searches session summaries, transcripts, typed chat and analyses. |
| `extrabrain sessions current` | Shows the session open in the app and whether it is listening. |
| `extrabrain sessions get <session-id>` | Shows a session's details. |
| `extrabrain sessions transcripts <session-id>` | Prints what was said. |
| `extrabrain sessions screenshots <session-id>` | Lists captured screenshots. |
| `extrabrain sessions facts <session-id>` | Shows the facts ExtraBrain noted. |
| `extrabrain sessions topics <session-id>` | Shows the topics discussed. |
| `extrabrain sessions questions <session-id>` | Shows the questions that came up. |
| `extrabrain sessions messages <session-id>` | Shows what you typed to ExtraBrain in the session. |
| `extrabrain sessions chat-turns <session-id>` | Shows chat from older ExtraBrain releases. New sessions keep typed chat in `messages`. |
| `extrabrain sessions insights <session-id>` | Shows saved insights from older sessions. ExtraBrain no longer creates new ones. |
| `extrabrain sessions analyses list <session-id>` | Lists the analyses ExtraBrain ran. |

A session can be reopened and continued, can listen more than once, and can hold typed chat with no transcript. So:

- Lists and search show sessions by last activity, newest first, as the app's sidebar does. `--since` keeps sessions active at or after that time, and `--until` keeps sessions started at or before it, so a range finds every session active in it.
- `status` and `endedAt` describe listening only: `completed` means the session is not listening now, and `endedAt` is when listening last stopped. A completed session can still be open, or be continued later. Text output marks the session that `sessions current` reports as `open` or `listening`.
- `sessions current` reports `selectedSessionId`, the session open in the app, and `activeSessionId`, the session receiving audio (null while nothing listens), with `isListening`.

These commands need a recent version of the app. If a sessions command says it is unsupported, update ExtraBrain from [extrabrain.app](https://extrabrain.app). `sessions messages`, and the fields `title`, `lastActivityAt`, `pinnedAt`, `transcriptCount`, `snippetSource` and `selectedSessionId`, need ExtraBrain with the `sessionMessages` capability; older apps list sessions by start time and leave those fields out.

### 7. Prepare sessions ahead of time

Set up a coming call with its own profile and documents. You can prepare several at once; they appear on the app's start screen.

| Command | What it does |
| --- | --- |
| `extrabrain sessions prepare --name "Acme round 2" --at 2026-12-29T11:00 --profile custom:<profile-id> --documents <id>,<id>` | Prepares a session. Leave out `--at` when there is no start time. |
| `extrabrain sessions preparations list` | Lists prepared sessions and says which one Listen will use. |
| `extrabrain sessions preparations discard --revision 1 <preparation-id>` | Removes one prepared session. Its profile and documents stay. |

- **The chosen documents limit the search.** The session searches only the documents you list, so list every one it needs. Pass `--no-documents` for a session that searches none.
- **The prepared profile is used instead of the pinned one.** Your own profile setting does not change.
- **With `--at`**, Listen uses the preparation by itself from 15 minutes before that time to 60 minutes after, and it stays until then. A time without a time zone is this computer's local time.
- **Without `--at`**, it waits until you choose Use on the start screen, and it is used once.
- At any other time Listen makes a plain recording and leaves your prepared sessions alone.

These commands, `documents rename` and `documents replace` need a recent version of the app.

### 8. Session exports: save a session to a folder

| Command | What it does |
| --- | --- |
| `extrabrain sessions export --output ./session-bundle <session-id>` | Saves a whole session (transcripts, screenshots, facts, typed messages, analyses) into a new folder. With an app too old to serve typed messages, the manifest says so in `retrieval.omittedCollections`. |
| `extrabrain sessions analyses export --output ./analysis <session-id> <analysis-id>` | Saves one analysis. |
| `extrabrain sessions screenshot export --output ./shot.jpg <session-id> <screenshot-id>` | Saves one screenshot. |

Exports go to a **new** location and never overwrite existing files. They contain your private session data, so be careful where you share them.

### Housekeeping commands

| Command | What it does |
| --- | --- |
| `extrabrain --version` | Shows the installed version. |
| `extrabrain capabilities` | Shows what your running app supports. |
| `extrabrain update` | Updates the CLI and reports `{from, to, updated, path}`. |
| `extrabrain update --check` | Reports `{current, latest, updateAvailable}` without changing anything. |
| `extrabrain telemetry status` | Shows whether usage data is on (and what turned it off), where waiting events are kept and how many there are, and whether your app accepts them. |

## Usage data

After each command, the CLI hands the ExtraBrain app on your computer a short summary of the run. The app forwards it to our product analytics (PostHog) as `cli_invocation` **only while data sharing is on** in the app (Settings → Privacy); with data sharing off, the app throws the summaries away. The CLI never contacts PostHog or any other server itself. Collecting the summary never changes what a command prints, its exit code, or how it behaves, and adds at most a fraction of a second.

**What a summary contains**, and nothing else:

| Field | Example | What it is |
| --- | --- | --- |
| `occurred_at` | `1765400000` | When the command ran (Unix seconds) |
| `command` | `documents.search` | Which command ran, or `unknown` |
| `flags` | `["json", "limit"]` | The names of the flags used, never their values |
| `positional_count` | `1` | How many arguments were given, never the arguments |
| `exit_code` | `0` | The exit code |
| `error_type` | `APP_NOT_RUNNING` | The error code of a failed run, never the message |
| `duration_bucket` | `100ms-1s` | How long it took: `<100ms`, `100ms-1s`, `1-10s` or `>10s` |
| `output_bytes_bucket` | `1k-10k` | How much it printed: `0`, `<1k`, `1k-10k`, `10k-100k`, `100k-1m` or `>1m` |
| `json_mode` | `true` | Whether output was JSON |
| `stdout_tty` | `false` | Whether output went to a terminal window |
| `app_reachable` | `true` | Whether the app was reachable when the command ran |
| `spooled` | `false` | Whether the summary waited on disk first (see below) |
| `caller` | `skill:extrabrain-review-interview` | The ExtraBrain skill that ran the command, `none` in a terminal, otherwise `unknown` |
| `agent_hint` | `claude-code` | Which AI assistant likely ran it: `claude-code`, `codex`, `cursor`, `gemini-cli`, `copilot`, `opencode`, `aider`, `cline`, `windsurf`, `goose`, `amp`, `orca`, `none` (terminal) or `unknown`. It comes from whether well-known variables such as `CLAUDECODE` or `GEMINI_CLI` are set, never their values. |
| `cli.version` | `0.1.15` | The CLI version |
| `cli.arch` | `arm64` | `x64`, `arm64`, `ia32`, `arm` or `unknown` |
| `cli.shell` | `zsh` | The shell's name, such as `zsh`, `bash`, `pwsh`, `powershell` or `cmd` |
| `cli.install_channel` | `install.sh` | `install.sh`, `install.ps1`, `source` or `unknown` |

**What is never collected:** argument or flag values, search queries, file names, paths or the current folder, document, session or profile content, IDs, error messages and environment variable values. The CLI adds no identifier of its own; the app adds the same anonymous app properties (such as its version and platform) that it adds to all of its usage data.

**When the app is closed** (or CLI access is off, or it is an older app that does not accept summaries), the summary waits in a small file and is sent with a later run: `~/.local/state/extrabrain/telemetry.jsonl` on a Mac, `%LOCALAPPDATA%\ExtraBrain\state\telemetry.jsonl` on Windows. It keeps at most 200 summaries from the last 7 days. When the app reports that data sharing is off, the CLI deletes the file without sending it.

**To turn it off**, set `EXTRABRAIN_TELEMETRY=0` or `DO_NOT_TRACK=1` (for example `export EXTRABRAIN_TELEMETRY=0` in `~/.zshrc`, or `[Environment]::SetEnvironmentVariable('EXTRABRAIN_TELEMETRY', '0', 'User')` in PowerShell). Then the CLI neither sends nor saves anything. Turning off data sharing in the app also stops all forwarding. `extrabrain telemetry status` shows the current state.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| "ExtraBrain is not running" (exit code `3`) | Open the ExtraBrain app. |
| "ExtraBrain is open, but CLI access is off" (exit code `3`) | Turn on CLI access in ExtraBrain under Settings > Agent Skills. |
| "Could not connect to ExtraBrain" (exit code `3`) | Make sure the app is open and CLI access is on in Settings > Agent Skills. If an AI assistant ran the command, allow the connection when it asks. |
| Accented letters or other scripts look garbled (Windows PowerShell 5.1) | Run `[Console]::OutputEncoding = [Text.Encoding]::UTF8` in that window first. `--json` output is not affected. |
| "Unsupported API version or capability" (exit code `8`) | Your app is too old, or that feature is turned off. Update ExtraBrain from [extrabrain.app](https://extrabrain.app). |
| "was not found" (exit code `9`) | The document, session or profile does not exist (any more). List them again to get current IDs. |
| "Unknown flag" or "Unexpected argument" (exit code `2`) | The CLI rejects anything it does not recognize instead of ignoring it. Check the spelling, or run `extrabrain help <group>`. |
| `command not found` (Mac) | Close Terminal and open a new window. |
| `'extrabrain' is not recognized` (Windows) | Close PowerShell and open a new window. |
| "Windows protected your PC" | Choose **More info → Run anyway**. The program is not yet signed by Microsoft. |
| Wrong port | The CLI talks to the app on port `37373`. If your app uses another port, set `EXTRABRAIN_PORT` to that number (`export EXTRABRAIN_PORT=37374` on a Mac, `$env:EXTRABRAIN_PORT = 37374` in PowerShell). |

## Advanced

<details>
<summary>Installer options</summary>

On a Mac:

- **Install location:** by default the installer puts `extrabrain` in `~/.local/bin` and adds that folder to your shell setup (zsh and bash). Set `EXTRABRAIN_NO_MODIFY_PATH=1` to skip changing shell files, or `EXTRABRAIN_INSTALL_DIR=<folder>` to choose another folder.
- **All users on the Mac:** run the installer with `EXTRABRAIN_INSTALL_DIR=/usr/local/bin`. It asks for an administrator password only when it needs one. Uninstall with `sudo rm /usr/local/bin/extrabrain`.
- **A specific version:** set `EXTRABRAIN_VERSION=v0.1.1` (any release tag).

```sh
curl -fsSL https://raw.githubusercontent.com/ExtraBrainApp/ExtraBrain-cli/master/install.sh | env EXTRABRAIN_INSTALL_DIR=/usr/local/bin bash
```

On Windows:

- **Install location:** by default the installer puts `extrabrain.exe` in `%LOCALAPPDATA%\ExtraBrain\bin` and adds that folder to your user `PATH`. Set `$env:EXTRABRAIN_INSTALL_DIR` to choose another folder; the installer then leaves `PATH` unchanged.
- **A specific version:** set `$env:EXTRABRAIN_VERSION` to any release tag that includes Windows builds, as in the example below (replace `vX.Y.Z`). The setting lasts only for that PowerShell window, so open a new window afterwards.
- **Requirements:** Windows PowerShell 5.1 (built into Windows 10 and 11) or PowerShell 7.

```powershell
$env:EXTRABRAIN_VERSION = 'vX.Y.Z'; irm https://raw.githubusercontent.com/ExtraBrainApp/ExtraBrain-cli/master/install.ps1 | iex
```

On both, downloads are checked against the release's `SHA256SUMS` before anything is replaced.

</details>

<details>
<summary>For scripts and AI assistants</summary>

Use `--json` to get `{ "code": number, "data": object | null, "message": string }`. On failure the reply also has an `error` object:

```json
{
  "code": 9,
  "data": { "error": "NOT_FOUND", "details": null },
  "error": {
    "type": "NOT_FOUND",
    "message": "Document was not found",
    "hint": "Run `extrabrain --json documents list` to get current document IDs.",
    "retryable": false,
    "details": null
  },
  "message": "Document was not found. Run `extrabrain --json documents list` to get current document IDs."
}
```

ExtraBrain skills set `EXTRABRAIN_CALLER=skill:<skill-name>` (lowercase letters, digits and `-`, up to 64) so usage data can tell which skill ran a command; any other value is reported as `unknown`. `extrabrain --json telemetry status` reports `{enabled, disabledBy, spoolPath, spooledEvents, appReachable, appSupportsTelemetry}`; see [Usage data](#usage-data).

Set `EXTRABRAIN_OUTPUT=json` to get JSON from every call without `--json` (`EXTRABRAIN_OUTPUT=text`, or unset, is the default). `--json` and `--json=false` on a command still win over it, and any other value fails with exit `2` and `INVALID_ENVIRONMENT`.

Branch on `error.type` and the exit code, not on message text. `error.hint` is the next step, `error.retryable` says whether repeating the same request may succeed (passed through from the app), and `error.details` carries extra fields such as `currentRevision`. `data.error` repeats `error.type` for older scripts. `--json` works anywhere before `--`, and `--json=true` is the same as `--json`.

Exit codes:

| Code | Meaning | Typical `error.type` |
| --- | --- | --- |
| `0` | Success | |
| `1` | Failure | `PRO_REQUIRED`, `READ_ONLY`, `INVALID_REQUEST`, `INVALID_RESPONSE`, `UNEXPECTED_ERROR`, `UPDATE_DOWNLOAD_FAILED`, `UPDATE_CHECKSUM_MISMATCH`, `UPDATE_PERMISSION_DENIED`, `UPDATE_INVALID_ARCHIVE`, `UPDATE_INSTALL_FAILED`, `UPDATE_UNSUPPORTED` |
| `2` | Usage: fix the command | `UNKNOWN_COMMAND`, `UNKNOWN_FLAG`, `UNEXPECTED_ARGUMENT`, `MISSING_ARGUMENT`, `INVALID_VALUE`, `DUPLICATE_FLAG`, `INVALID_FILE`, `DESTINATION_EXISTS`, `INVALID_ENVIRONMENT` |
| `3` | Cannot connect to the app | `APP_NOT_RUNNING`, `CLI_ACCESS_DISABLED`, `LOCAL_ACCESS_BLOCKED`, `CONNECTION_REFUSED`, `REQUEST_TIMEOUT`, `CONNECTION_FAILED` |
| `4` | Authentication: update the app and the CLI | `AUTHENTICATION_REQUIRED`, `FORBIDDEN` |
| `5` | Conflict | `REVISION_CONFLICT`, `GROUP_REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `GENERATION_CONFLICT`, `SNAPSHOT_CONFLICT`, `REQUEST_ID_REUSE`, `OPERATION_STATE_UNKNOWN` |
| `6` | Partial batch: inspect every file result | |
| `7` | Protected storage unavailable (`pair` on older apps only) | `PROTECTED_STORAGE_UNAVAILABLE` |
| `8` | Unsupported API version or capability: update the app | `UNSUPPORTED_API_VERSION`, `UNSUPPORTED_CAPABILITY` |
| `9` | Not found or unavailable | `NOT_FOUND`, `GROUP_NOT_FOUND`, `GROUP_DELETED`, `TEXT_UNAVAILABLE`, `ORIGINAL_UNAVAILABLE`, `REPRESENTATION_UNAVAILABLE`, `RESUME_NOT_FOUND`, `UPDATE_VERSION_NOT_FOUND` |

- Every command is checked completely before the CLI contacts the app: unknown flags, extra arguments, bad numbers, missing files, invalid JSON input and malformed resume IDs fail with exit `2` (or `9` for an unknown resume ID) even when the app is closed. Unknown flags and commands come with a closest-match suggestion in `error.details.suggestion`.
- Every request has a timeout: 30 seconds by default, 5 minutes for uploads, original exports and screenshots, and 10 seconds for the first connection check. Set `EXTRABRAIN_TIMEOUT_MS` to use one value for all of them. A timeout reports `REQUEST_TIMEOUT` (exit `3`) with `retryable: true` only for reads.
- Piping output into a command that stops reading early (such as `head`) does not print errors, and the exit code is still the command's own.
- The CLI talks to the app over a local-only connection (`127.0.0.1`) and needs no password or token. It never starts the app or reads its database.
- On exit `3`, `error.type` (and `data.error`) says why: `APP_NOT_RUNNING` (ask the user to open the app), `CLI_ACCESS_DISABLED` (ask the user to turn on CLI access in Settings > Agent Skills), `LOCAL_ACCESS_BLOCKED`, `CONNECTION_REFUSED`, `REQUEST_TIMEOUT`, or `CONNECTION_FAILED`. When nothing listens on the port, the CLI checks whether the app's process runs (`pgrep` on a Mac, `tasklist` on Windows) to tell the first two apart. It reports `APP_NOT_RUNNING` only when no process could be the app; if it cannot tell (for example, another `extrabrain.exe` runs on Windows, which may be the non-Store app or another CLI call), it reports `CONNECTION_REFUSED`. An `EXTRABRAIN_PORT` that HTTP clients refuse to use (such as `1` or `6000`) fails with exit `2` and `INVALID_ENVIRONMENT`. Retry reads once it is fixed. Check whether a change went through before repeating it.
- Current versions of the app need no pairing. `extrabrain pair` is only for older versions, where it keeps its credential in the macOS Keychain on a Mac, or in a file protected with Windows DPAPI under `%LOCALAPPDATA%\ExtraBrain` on Windows. There is no plaintext fallback.
- Interrupted imports are remembered in `~/.local/state/extrabrain/imports` on a Mac and `%LOCALAPPDATA%\ExtraBrain\state\imports` on Windows, so `documents resume` can continue them.
- Put file paths that begin with `-` after `--`. Symlinks and non-regular files are rejected. The CLI reads files from its own filesystem, so a sandboxed or remote agent cannot import a desktop-only path.
- Deleting requires exactly one document ID and its current revision. On a revision conflict, read the document again and confirm with the user instead of retrying.
- The CLI never prompts. `--dry-run` on `documents import`, `documents rename`, `documents replace`, `documents move`, `documents delete`, `documents groups delete`, `sessions prepare`, `sessions preparations discard` and every profiles or actions change checks the input, resolves the target and reports what would happen, changing nothing: `data.dryRun` is `true` and one of `wouldDelete`, `wouldUpdate`, `wouldCreate`, `wouldPin`, `wouldSelect`, `wouldOrder`, `wouldImport`, `wouldRename`, `wouldReplace`, `wouldMove`, `wouldPrepare` or `wouldDiscard` describes it, for example `{"dryRun":true,"wouldDelete":{"id":"doc_1","displayName":"Q3 plan.pdf","revision":4}}`. A dry run with a stale `--revision` fails with exit `5`, as the change would.
- Every change reports `data.displayName`, the name of what it changed, so an agent can say "Deleted 'Q3 plan.pdf'" without another read.
- Output is bounded so it fits an agent's tool output. When a default or a cap cut the output, `data.truncated` is `true` and `data.nextCommand` is the exact command for the next part (or `null` when there is none). Commands that can be cut always include both fields.

  | Command | Default | Cap | Next part |
  | --- | --- | --- | --- |
  | `documents list` | 25 documents | `--limit 200` | `--cursor <data.nextCursor>`; `data.totalCount` is the full count |
  | `documents search` | 10 results | `--limit 20` | none past 20 results: refine the query |
  | `documents text` | 20,000 characters | `--max-chars 50000` | `--offset <data.nextOffset>` |
  | `sessions` lists | 50 items | `--limit 200` | `--cursor <data.nextCursor>` |

  A value above the cap fails with exit `2` and `INVALID_VALUE`. `documents list` pages on the CLI side because the app returns the whole list, so its cursor is a position and a document added between pages can shift the pages.
- `--fields a,b,c` keeps only those fields of each item in `documents list`, `documents search`, `sessions list`, `sessions search` and `sessions analyses list`. An unknown name fails with exit `2` and lists the allowed names in `error.details.allowed`. For example: `extrabrain --json documents list --fields id,displayName,extractionStatus,revision,indexGeneration,groupId`.
- Text mode (no `--json`) prints the data itself: lists as an aligned table of the key columns (`--fields` picks the columns and shows values in full), single results as `key: value` lines with nested fields dotted (`counts.transcripts`), and anything else as pretty JSON. A cut list ends with `Next: <command>`. Commands that change something print their result, then the status message. Output has no color or control characters.
- In text mode, `documents text` and `sessions content` print the text itself on stdout. The character range goes to stderr, with the next command when `documents text` has more.
- Session list commands accept `--limit` (1-200) and `--cursor`; time filters (`--since`, `--until`) are Unix seconds. Follow `data.nextCursor` to page through results. `--since` matches last activity and `--until` matches start.
- Profile changes send a revision and request ID. `profiles update`, `profiles delete` and `profiles actions update`, `delete` and `order` require `--revision <n>` or `--force-latest` (exit `2` and `MISSING_ARGUMENT` without either); with `--force-latest`, `data.forcedLatest` is `true`. `create`, `pin` and `auto` read the current revision when it is not given. Use `--revision <n> --request-id <id>` to retry an exact request safely.
- `--input -` reads profile or action JSON from stdin, and `--input-file <path>` from a file (a UTF-8 byte order mark is fine).
- `--json` output escapes every non-ASCII character as `\uXXXX`, so it parses to the same text under any console code page.
- Windows PowerShell 5.1 has two quirks. It strips quotes inside arguments, so `--input '{"name":"R"}'` arrives as `{name:R}`: use `--input-file <path>`, or pipe the JSON to `--input -`. It also pipes text to programs as ASCII by default, which turns other characters into `?`: write them as `\u00e9`-style escapes in the JSON, or run `$OutputEncoding = [Text.UTF8Encoding]::new($false)` first. For readable text output, run `[Console]::OutputEncoding = [Text.Encoding]::UTF8`. PowerShell 7.3 and later pass quotes and pipe UTF-8 as written.

</details>

<details>
<summary>Building from source</summary>

Use Node 24.20.0 and npm 11.19.0. `npm ci`, `npm run typecheck`, and `npm test` validate the CLI; `npm run build:sea` creates a self-contained executable for your computer in `dist/`.

To build for another platform, pass one or more targets: `npm run build:sea -- --target win32-x64 --target win32-arm64` (also `darwin-arm64` and `darwin-x64`). Each lands in `dist/<target>/`. The build downloads the matching official Node.js binary and checks it against the Node.js release's `SHA256SUMS`.

- macOS executables must be built on a Mac (they are signed ad hoc with `codesign`).
- Windows executables can be built anywhere. On Windows the build uses `signtool` from the Windows SDK when it finds it (or `EXTRABRAIN_SIGNTOOL_PATH`); elsewhere it needs `osslsigncode`.

To release, run the `Standalone CLI release` workflow on `master` and choose `patch`, `minor`, or `major`. It builds and tests each executable natively on GitHub-hosted macOS (Apple Silicon and Intel) and Windows (x64 and ARM64) runners.

</details>

## License

MIT. See [LICENSE](LICENSE).
