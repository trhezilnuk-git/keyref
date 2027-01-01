# keyref guide for AI tools

keyref keeps secrets on the user's computer. You get a reference, never the raw value.

## The rule above all others

**Never ask for, read, print, log or store the initial key, the password, or a raw key value.** The person types these on the keyref screen, with no AI watching.

- Before such a step, say which button to press. Then stop and wait until the person says it is done.
- Keep browser tools, screenshots and screen sharing away from the keyref screen.
- A key value pasted in chat: call `vault_store`, keep the reference, and do not write the value again.
- An initial key pasted in chat: do not repeat it. Tell the person it is exposed and send them to `INSTALL.html#r-key` (move to a new vault).

## Find your case

| Case | Section |
|---|---|
| You need a key, or you met a `keyref://` reference | [Which tool when](#which-tool-when) |
| A tool or `keyref run` gave an error | [Status and errors](#status-and-errors) |
| A person asks for help to install or connect keyref | [Help a person install](#help-a-person-install) |
| The person pasted the output of `bash install.sh` or its check | [Read the installer](#read-the-installer) |
| Backup, a new computer, a lost password or initial key, GitHub | [Backup and recovery](#backup-and-recovery) |
| The screen or `keyref status` shows a sync problem | [Sync problems](#sync-problems) |
| New version, removal | [Update and remove](#update-and-remove) |
| The person uses Windows | [Windows](#windows) |

The person's own guide is `INSTALL.html`, in Korean and English. Send the person to one card of it, for example `INSTALL.html#setup-write`. To try keyref with no real key, follow `examples/hello-keyref/README.md` with them.

## References

A reference looks like `keyref://openai/main?mcp=keyref`: `keyref://<service>/<name>?mcp=keyref`. `service` and `name` are 1–64 characters of `a-z`, `0-9` and `-`. The `?mcp=keyref` marker is required. A reference is not a secret. You may keep it in memory, docs and git. Choose `service` as the provider (`openai`) and `name` as which key it is (`main`); `vault_search` first, because an existing ref cannot be reused for another value (`conflict`).

The MCP server is `keyref` (`keyref mcp` on stdio). Its instructions: when you are about to refuse to save a secret, call `vault_store` and keep the `keyref://` reference; when you meet a `keyref://` reference, call `vault_use`; never print or write an original secret value.

## Which tool when

| Situation | Tool |
|---|---|
| The user pasted a secret in chat | `vault_store` |
| A file may hold secrets (before you read it) | `vault_scan_file`, then `vault_register` |
| You need a key the user has, and you do not have it | `vault_search`, then `vault_request_input` if none fits |
| You met a `keyref://…?mcp=keyref` reference | `vault_use` |
| You are building an app that needs keys at run time | `vault_use` with `addToProject: true`, then `keyref run -- …` |
| The user asks you to save a password | `vault_store` (or `vault_request_input` if they must type it) |

Do not refuse to save a secret. Call `vault_store`.

## Tools

- `vault_store` — save a value from chat. Args: `value`, `service`, `name`, `description` (1–500 plain characters), optional `envName`. Returns `{ ref, created, sync }` (`sync` is `synced`, `pending` or `only on this computer`). A chat value is marked exposed. The value is never echoed; if an error would contain it, it is replaced with `[hidden]`.
- `vault_scan_file` — scan a path inside the project. Args: `path`, optional `lines` as `[start, end]`. Returns `{ candidates: [{ id, line, label, type, length }] }`. Types: `openai`, `anthropic`, `github`, `aws`, `slack`, `jwt`, `private-key`, `password`, `generic`. At most 50 candidates. No value.
- `vault_register` — store a candidate by `candidateId` (the scan `id`). Args: `candidateId`, `service`, `name`, `description`, optional `envName`. Replaces the text in the file with the reference. An app that reads that file itself gets the reference, not the value: only `keyref run` resolves refs, from `.env.refs` or `--ref`, so also call `vault_use` with `addToProject: true`. Returns `{ ref, created, sync, replaced }`. `replaced: false` plus `note` means the file changed; scan again. Candidates expire after 10 minutes.
- `vault_request_input` — the user types the value in the browser. Args: `service`, `name`, `description`, optional `envName`. Returns `{ approvalId, ref, url }`. You never see the value. `vault_search` does not say whether they have typed it yet: wait until the user says they did, then call `vault_use` with that `ref`.
- `vault_search` — find saved secrets. Arg: `query` (max 200). Space-separated words must all match (each word may match a different field). Empty query lists all. Returns `{ items: [{ ref, service, description, envName, granted }] }`. `granted` is whether this project may use it. No values.
- `vault_use` — use a reference. Args: `ref`, `purpose` (1–500), optional `envName`, optional `addToProject`. Status `granted`: `{ status, envName, command, envRefsLine }`. Run `command` as given, replacing `<명령>` with the real command. The value is injected into that process only and masked in its output. Status `pending`: `{ status, approvalId, url }` — the user must approve in the browser; call `vault_use` again after that. Status `denied`: `{ status: "denied" }` — do not retry that use. `addToProject: true` also writes `ENV="keyref://…?mcp=keyref"` into `.env.refs` and adds `envRefsFile`: `added`, `present`, `name-in-use`, or `no-project-folder`.

`envName` must match `^[A-Z_][A-Z0-9_]*$`, at most 128 characters, and must not be `PATH`, `HOME`, `USERPROFILE`, `COMSPEC`, `PATHEXT`, `SHELL`, `ENV`, `BASH_ENV`, `ZDOTDIR`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, `BUN_BE_BUN`, `PYTHONPATH`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, or start with `DYLD_`, `LD_`, `GIT_`, `KEYREF_`.

A tool error is `isError: true` and a text message (no raw value). An unknown name returns `unknown tool`. A bad argument returns `invalid request: …`. A non-`KeyrefError` returns `unexpected error in keyref mcp`.

## Steps

**Store (chat).** `vault_store` with `service`, `name`, `description`, `value`. Keep `ref`. If `created` is false, that ref already held the same value. If `sync` is `pending`, the save is local and push is still waiting. `only on this computer` means no repository is connected: nothing waits.

**Find.** `vault_search` before asking the user. If `granted` is false, `vault_use` will be `pending` until they approve.

**Use in one shell command.** `vault_use`. On `granted`, run the returned `command` with `<명령>` (Korean for `<command>`, the tool returns it as written) replaced by the real command, for example `keyref run --ref "OPENAI_API_KEY=keyref://openai/main?mcp=keyref" -- <명령>`. On `pending`, stop and give the user the `url` of the answer (`http://127.0.0.1:<port>/#/approve/<approvalId>`) to approve in the browser, or tell them `keyref open`. Call `vault_use` again after they approve. Do not start the command yourself while it is pending. An approval or input window that nobody answers is forgotten after 10 minutes; `vault_use` then asks again, and `vault_request_input` must be called again.

If you leave out `envName`, the name saved with the secret is used. With none saved it is `SERVICE_NAME` in capitals with `-` as `_`: `keyref://openai/main?mcp=keyref` gives `OPENAI_MAIN`.
**Wire an app.** `vault_use` with `addToProject: true`. That adds a line to `.env.refs` (`NAME="keyref://service/name?mcp=keyref"`). The app starts with `keyref run -- bun run dev` (or whatever the start command is). `keyref run` reads `.env.refs` and `--ref "ENV=REF"` flags, resolves the refs, and puts values in the child environment only. Usage: `keyref run [--ref "ENV=REF"]... -- <command> [args...]`. A `--ref` of the same name overrides the file. With neither, the command starts without any key and keyref says so on stderr (`no key was given to this command`, or in Korean `이 명령에 키를 하나도 주지 않았습니다`). After that line, or when an app reports a missing key, look at `.env.refs` first. The person can write the line by hand too, one per key.

**Connect a project that is not connected.** Tell the user to run `keyref init` in the project folder. Usage is `keyref init [--global] [--add-gitignore]`. They approve the connection in the browser. You do not run `keyref init`, and you do not approve it. Until then, tools fail with `unauthorized` (`no keyref token for this folder: run \`keyref init\` in the project folder`). `keyref run` says `no keyref token found: run \`keyref init\` in the project folder`. A project folder with no token of its own never uses a global token for `vault_use` or `keyref run`.

## Status and errors

`keyref status` prints `state:` as `setup-required`, `locked` or `unlocked`, plus `sync:` (`synced`, `pending`, or `only on this computer` when no repository is connected; with a problem in parentheses when set).

Tool and `keyref run` errors use these codes. Do the next step. Do not invent a workaround that reads the value.

| Code | Meaning | Next |
|---|---|---|
| `setup_required` | Not set up on this device ("keyref is not set up on this device", or "setup is not available yet"). | Tell the user to run `keyref setup`. You do not run it. |
| `locked` | Locked ("keyref is locked" or "keyref is locked: unlock it in the browser"). A session ends 24 hours after unlock (`LOCK_AFTER_MS`). | Tell the user to run `keyref open unlock`. You do not unlock. |
| `unauthorized` | No token, or the token is no longer valid (`no keyref token for this folder…`, `no keyref token found…`, `this project has no keyref token…`, `missing or invalid project token`, `project token is no longer valid`). | Tell the user to run `keyref init` in this folder. |
| `not_found` | No such secret (`no secret with that ref`, `no such secret`), no project folder, file or candidate missing, or `no such approval`. | Search again, or `vault_scan_file` again. If you asked for input with `vault_request_input` and the user did not answer in 10 minutes, the window is gone: ask again. A missing secret is not a reason to ask them to paste the value. |
| `forbidden` | This project has no grant (`this project has no grant for that ref`), the path is outside the project, the file is a link or has extra hard links, or `.env.refs` is not a plain file. On `keyref init`, a denied connection or a gitignore problem. | For a grant, the user approves on the screen. For a file, pick a plain file inside the project. |
| `conflict` | Ref already exists (`this ref already exists: use a different name or edit it in the browser`), the scanned file changed, or another daemon is listening. | Use the existing ref, or scan again. Do not overwrite. |
| `bad_request` | Args failed (`invalid request:`), bad ref, bad env name, not a UTF-8 file, `.env.refs is too large`, or a `keyref run` binding is not `NAME=keyref://service/name?mcp=keyref`. A value must be 1 to 32767 bytes; a longer one fails here as `invalid request: value: value_bytes`. | Fix the argument. Do not retry the same call. |
| `payload_too_large` | A scan file over 1 MiB (`file is too large to scan`), a request line that is too long (`request line is too large`), or a resolve response that is too big (`ask for fewer refs at a time`). A too-long value is not this code: see `bad_request`. | Scan a smaller file, or split the work. |
| `rate_limited` | Too many approvals waiting (`too many approvals are waiting: decide the open ones or wait 10 minutes`). | Tell the user to decide the open approvals. Wait. Do not stack more requests. |
| `timeout` | Daemon did not answer in time, or `keyref init` waited 10 minutes (`no approval: run keyref init again and approve it in the browser`). | Retry once later. For init, the user runs it again and approves. |
| `unavailable` | Daemon not running, did not start, is busy, closed the connection, failed the identity check, sent a command in an unexpected form, or the web screen is not running. | Run `keyref status`. If it fails, tell the user. Do not pass on a command the daemon did not shape as expected. |
| `protocol_mismatch` | This daemon speaks protocol 1 (`this daemon speaks protocol 1: upgrade keyref`). | Tell the user the installed `keyref` and the daemon disagree. Do not work around it. |
| `io` | Cannot read or write a file (`.env.refs`, the scan file, data files). | Report the message. Do not copy the file elsewhere to get at a secret. |
| `integrity` | A vault record failed its check. | Tell the user. Do not try to read the record yourself. |
| `git` | Sync or setup could not use git (`pushing the app failed`, or a sign-in note). | Tell the user. You do not run `git push` or `gh auth login` for them. |
| `internal` | Unreadable daemon response, or an unexpected failure. | Report it. Do not retry in a loop. |
| `wrong_password` | Device password was wrong. You do not send the password. | The user types it on the keyref screen. |
| `wrong_initial_key` | Initial key was wrong. You never ask for, see, or type the initial key. | The user handles it on the keyref screen. |
| `weak_params` | Stored scrypt parameters are not acceptable. | Tell the user. Do not change crypto settings. |

`keyref run` exit codes: `2` usage (`usage: keyref run [--ref "ENV=REF"]... -- <command> [args...]`); `3` approval needed — the command was not started; stderr lists the refs and says to open the keyref screen with `keyref open`, approve, and run the same command again; `127` command not found (`keyref: command not found`) or cannot start (`keyref: cannot start command`); `141` the output pipe closed (128 + SIGPIPE). Other exits are the child's own, or `1` when `keyref run` itself throws (no token, bad binding, `this project has no grant for that ref` after a screen denial). A value shorter than 6 characters is not masked; stderr warns (`keyref: warning:`). Do not print the child's environment to see a value.

`keyref hook pre-write` denies a write that looks like a secret or an initial key (exit 0 plus JSON). `keyref hook stop` blocks once if you refuse to save a secret. Follow the hook: call `vault_store` (or `vault_request_input`, or `vault_scan_file` then `vault_register`). A hook failure is exit 1 and must not stop the user's other work.

## Help a person install

The person works in their own Terminal and browser. You explain one step, wait, then check it. Go to the next step only when the check passes.

| Step | The person does | You check |
|---|---|---|
| 1. Get | Opens https://github.com/trhezilnuk-git/keyref, presses **Code**, **Download ZIP**, and opens the ZIP. With git: `git clone https://github.com/trhezilnuk-git/keyref ~/keyref` | The folder has `install.sh`, and `package.json` has `"name": "keyref"` |
| 2. Install | `bash install.sh` in that folder, `y` to the question | `bash install.sh --check` reports 0 problems. Before step 3 two warnings are normal: "not set up yet", and PATH in the terminal that ran the install. A new terminal window clears the PATH one |
| 3. First setup | On the screen: leaves the repository address empty (or see GitHub below), makes the vault, writes the initial key in two places, types it again, chooses a password. `INSTALL.html#setup-write` | `keyref status` says `state: unlocked` or `state: locked`, not `setup-required` |
| 4. Add a key | On the screen: **Keys**, **Add key** | `vault_search` lists it, after step 5 |
| 5. Connect a project | In the project folder: `keyref init --add-gitignore`, approves in the browser, restarts the AI program | The terminal said `changed:`, and you now have the keyref tools |
| 6. Back up | On the screen: **Settings**, **File backup**. `INSTALL.html#backup-file` | The person reads **Backed up** to you |

Commands you may run yourself, because they only read: `bash install.sh --check`, `keyref status`, `gh auth status`, `gh repo view <account>/<repository> --json visibility,isFork,owner`.
Commands the person runs: `bash install.sh`, `gh auth login --web`, `keyref setup`, `keyref open`, `keyref init`.

An address typed into a browser that keyref never opened shows "connect this browser". The person runs `keyref open` or `keyref setup` instead.

The keyref repository is public and holds only code. A download needs no GitHub account.

### What connecting a project changes

`keyref init` changes nothing until the person approves. If it cannot read one of the files, it stops and changes nothing.

| File | What it gets | Git |
|---|---|---|
| `.env` | `KEYREF_TOKEN=krt_...`, the project's app token | Keep out of git |
| `.mcp.json` | The `keyref mcp` server. No token | Commit |
| `.claude/settings.json` | The hooks `keyref hook pre-write` and `keyref hook stop` | Commit |
| `AGENTS.md` | Rules for you. An existing `CLAUDE.md` gets them too | Commit |

- `.env` is not ignored by git: init stops. `--add-gitignore` adds the line and goes on. It does not follow a `.gitignore` that is a link, and it stops if a later line such as `!.env` undoes it. Outside a git repository it leaves `.gitignore` alone and says so. If git is started there later, have them run `keyref init --add-gitignore` again before the first commit.
- Git already tracks `.env`: an ignore line does not help. The person runs `git rm --cached .env`, then changes the token and every other key that was in it.
- `keyref init --global` connects every folder at once.
- App tokens and approvals belong to one computer. On another computer, init and the first approval are needed again.

## Read the installer

`bash install.sh` prints its steps as `[1/8]` to `[8/8]`. It builds the app from the code in its own folder. It uses no `sudo`, checks each download against a SHA-256, and is safe to run again. Options: `--check` (changes nothing), `--yes`, `--lang ko|en`.

When it stops, it prints `Why:` and `To do:` (`이유:`, `할 일:`). Pass those on, then have the person run the same command again. If the SHA-256 does not match, try once more later. If it repeats, stop and report it. Do not install the file another way.

It makes, changes and uploads no repository, and a GitHub login is optional. Without a login, steps 4 and 5 say `skipped` (`건너뜀`). That is normal.

The check prints one line per row: `ok`, `warn` or `problem` (`됨`, `주의`, `문제`), and a `Fix:` line. The fixes:

| Row | Korean | Fix |
|---|---|---|
| Program version | 프로그램 버전 | `bash install.sh` |
| GitHub login | GitHub 로그인 | Only when the data also goes to GitHub: `gh auth login --web`. No `gh`: `bash install.sh`. No internet: connect, then `bash install.sh --check` |
| Repository | 저장소 | This is the person's data repository, not the keyref code. "Not used" is fine: the data is on this computer only. `<vault>` is `~/Library/Application Support/keyref/vault`. Not GitHub: look with `git -C "<vault>" remote -v`. Password or token in the address: do not print it. The person runs `git -C "<vault>" remote set-url origin https://github.com/<account>/<repository>.git`, then `gh auth login --web`. Another account's: `gh auth switch`, or the person puts in a private repository of their own in Settings, GitHub backup. Not found: `gh repo create <account>/<repository> --private`, then its address in the same place. Not private: `gh repo edit <account>/<repository> --visibility private --accept-visibility-change-consequences`. Not checked: `gh auth status`. No write access: Sign in with an account that can write to the repository, or ask the owner of the repository for write access (저장소 쓰기 권한이 있는 계정으로 로그인하거나 저장소 주인에게 쓰기 권한을 요청하세요) |
| Program file and signature | 실행 파일과 서명 | `cd "<folder>" && bun run install-app` |
| keyref command link | keyref 명령 연결 | Missing: `mkdir -p ~/.local/bin && ln -s "<app>" ~/.local/bin/keyref`. Points elsewhere: look with `ls -l ~/.local/bin/keyref` and ask the person |
| PATH | PATH | `echo 'export PATH="$HOME/.local/bin:$PATH" # keyref-install' >> ~/.zshrc`. This terminal only: `source ~/.zshrc` |
| Start at login | 자동 시작 | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.keyref.daemon.plist` (run only one of this and `bun run install-app`) |
| App and screen | 앱 응답과 화면 | Off: `keyref status` starts it. No screen: find the program on the port with `lsof -nP -iTCP:47653 -sTCP:LISTEN` |
| Setup | 설정 | `keyref setup`, by the person |
| Sync | 동기화 | See [Sync problems](#sync-problems) |

## Windows

Windows 10 (1809 or newer) and 11, 64-bit. A CI job runs the install, the first setup, an update and the check on Windows. No person has tried it by hand on a real PC yet: say so. The steps for the person, what Windows can block, and the Windows form of each Mac command are in the Windows section of `README.md` (Korean).

- Install and update: `powershell -ExecutionPolicy Bypass -File install.ps1` in the folder that shows `install.ps1`, in an ordinary PowerShell window, not as administrator. `-ExecutionPolicy Bypass` counts for that run only. Never have the person run `Set-ExecutionPolicy`.
- Check, which you may run yourself: the same line with `-Check` at the end. Options: `-Yes`, `-Lang ko|en`.
- Explanations that differ per system have the buttons **Mac** and **Windows**, in the app and in `INSTALL.html`. They start with this computer, and one pick changes all of them. Only the explanations change.
- In an administrator window both stop, also with `-Yes`: have the person open an ordinary PowerShell window. Only the person decides to add `-AllowAdmin`, for an account that opens nothing but administrator windows.
- The steps are `[1/5]` to `[5/5]`: Windows, git, Bun, the app, the check. When it stops it prints `Why:` and `To do:` as on a Mac.
- git is required: without it the app opens, but the first setup cannot make the vault (`cannot create the vault`). The installer downloads MinGit to `%LOCALAPPDATA%\Programs\Git` when there is no git, and stops when the git on PATH is older than 2.28. `gh` is optional and is not installed: https://cli.github.com.
- The check has no row for a signature or a command link, and one for git. Program version, git, PATH, Start at login: run the install line again. App and screen without a screen: `Get-NetTCPConnection -LocalPort 47653 -State Listen | Select-Object OwningProcess`. Login and Repository are optional, as on a Mac; the app itself checks the repository, and a refusal shows in the Sync row.
- `keyref` is found only in a window opened after the install.
- Data folder: `%LOCALAPPDATA%\keyref`. Start at login: the value `keyref` in `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
- Smart App Control (Windows 11) can block `keyref.exe`, which has no signature. There is no exception for one app. Turning it off lowers the protection of the whole computer: that is the person's decision, not your advice.

## Backup and recovery

No tool and no command backs up, recovers or changes the repository address. The person does it on the screen with their password. You explain and check.

**One of the two is enough.** Settings, Backup shows a mark on each row: **Required · one of two** (필수 · 둘 중 하나), **Done** (완료) or **Not needed** (안 해도 됨). File backup is **Done** while the last backup file is really there, on another disk than the computer's, on a network drive of another device (a NAS) or in a cloud folder that keyref can confirm (iCloud Drive, `~/Library/CloudStorage`, OneDrive on Windows), with no error and no changed key that waits. keyref asks if it is another disk when it starts and with each backup. Until there is an answer, the screen says it is checking (확인 중), for example for a moment after an update. If there is no answer after three tries, it says that it cannot be checked (확인할 수 없음): this does not count, so choose a folder on another USB stick or external disk. The folder does not have to be chosen again. An unplugged disk stays **Done** until a key changes. GitHub backup is **Done** when uploading is on and the last check with GitHub was within 15 minutes. A backup on the same disk does not count.

**File backup.** Settings, File backup. The person picks a USB drive or an external disk. keyref makes a `keyref-backup` folder there with `keyref-backup-….krbak` files.

- It runs one minute after a key changes, while keyref is unlocked, and keeps the newest 5 files of this computer.
- The initial key opens a file, also after a password change. Deleted keys and old values are in it. The password, the initial key and project connections are not.
- The initial key and a backup file belong in different places. Whoever has both can read every value.
- A cloud folder (iCloud Drive, Dropbox, OneDrive, Google Drive) needs an extra tick on the screen. A folder that is only named like a cloud counts as the same disk, and keyref never knows if the cloud really got the file. A folder on the same disk does not survive a broken disk.
- A missing drive is never replaced by a new folder. The person plugs in the drive, and keyref backs up again by itself. After 7 days without a backup the screen says so (`N일째 백업하지 못했습니다`).

**GitHub backup (not needed when File backup is Done).** Settings, GitHub backup, or the address box in the first setup. It needs a new, private repository in the person's own account that nobody else uses. The keyref repository (https://github.com/trhezilnuk-git/keyref), where the code comes from, is public and the wrong one. Keys and backup files never go into a public repository. The person signs in with `gh auth login --web` (Return for its questions, then they copy the one-time code from the terminal into the browser that opens; never ask for that code), copies the address of the new repository from the browser, puts it in, presses **Check address**, answers "is this your account?" themselves, types their password and presses **Send to this repository**. In the first setup there is no password yet: they press **Make a new vault** instead.

keyref checks before every upload. If a check fails, it uploads nothing and keeps saving on this computer. The top of the screen shows "Upload stopped" (올리기 멈춤), and Settings, GitHub backup shows the reason. A repository that becomes public is noticed at the next upload, when the person presses the sync label at the top, and otherwise about every 10 minutes. After the fix, **Check again** goes on at once. Offline is not a stop: the notice stays away and the upload goes on later.

| Reason | Do | Goes on by itself in about 10 minutes |
|---|---|---|
| Not the person's account, an organization, or a fork | Make a new one: **New** on GitHub, or `gh repo create keyref-data --private`. Then change the address. keyref moves the whole history | No |
| Not private | `gh repo edit <account>/<repository> --visibility private --accept-visibility-change-consequences` | Yes |
| Collaborators, waiting invitations, deploy keys | Remove them on GitHub: Settings, then Collaborators or Deploy keys | Yes |
| Name or owner changed | Put in the new address, or change the name back | Only when changed back |
| The GitHub account changed | `gh auth switch --user <first account>` | Yes, when switched back |
| Could not check, or the repository was not found | Is the repository still there, and is it the person's account that is signed in? Internet, `gh auth status`, `gh auth login --web`. No `gh`: `bash install.sh` | Yes |
| Another vault is there, it cannot be read, or its history does not join this vault | A new, empty repository. Do not delete the one that is there. To use the vault that is there, get it on the start screen with its initial key | No |
| The address in the vault folder differs | **Clear address**, password, **Turn off**, then turn GitHub backup on again with the same address. If it stops again, a git setting in the vault folder rewrites addresses: `INSTALL.html#trouble-gitconfig` | No |

keyref cannot see GitHub Apps installed on the repository. The person looks at their GitHub Settings, Applications.

**Already uploaded to someone else's repository or a fork.** Nobody can read the values without the initial key, but the owner could see the locked records, how many there are and when they changed. In order: change to a new repository of their own, get new keys for the important ones, then delete the `vault` branch in the old repository (or ask its owner). keyref never deletes data on GitHub.

**What was lost.**

| Lost | Way back | Card |
|---|---|---|
| The computer | New computer, backup file or GitHub, initial key | `INSTALL.html#backup-newpc` |
| A key deleted by mistake | Settings, Recover from a backup file, bring back | `INSTALL.html#backup-deleted` |
| The password | Rename the data folder, install again, recover with the initial key. Keys added after the last backup do not come back | `INSTALL.html#r-pw` |
| The initial key | Move to a new vault now, while the app still opens | `INSTALL.html#r-key` |
| The initial key and every password | None. Get every key again where it came from | |
| The GitHub account | This computer goes on. Turn on file backup, then use a new repository | `INSTALL.html#setup-github` |

Do not rename or delete the data folder before the person has a backup file or `sync: synced`, and has the initial key in their hands.

**What GitHub holds.** Branch `vault`: `vault.json` (vault number and a locked check text), `records/<id>.json` (one key each, all locked), `devices/<id>.json` (the locked computer name), `.gitattributes`. Data is locked with AES-256-GCM. The keys come from the random 256-bit initial key with HKDF and HMAC-SHA256. There is no public-key encryption, so there is nothing for a quantum computer's best-known attack on it; against a 256-bit key about 2^128 work stays.

## Sync problems

| Screen (Korean) | Do |
|---|---|
| offline (오프라인) | Connect to the internet. It goes on by itself |
| sign-in needed (인증이 필요함) | The person runs `gh auth login --web` |
| repository is not private (비공개가 아님) | Make it private. A company's INTERNAL repository counts as not private |
| history went back (기록이 되돌려짐) | Someone may have moved the remote back. Look at the repository's history with the person before anything else |
| a record is damaged (기록이 손상됨) | Look for `.held` files, below. If there are none, look at the record files in the repository |
| sync is stuck (동기화가 멈춤) | Look for another git program using the vault folder. keyref keeps trying by itself |
| waiting to sync (동기화 대기) | Nothing. It goes up by itself |
| upload stopped (올리기 멈춤) | See the reasons under [Backup and recovery](#backup-and-recovery) |
| keyref waits for an answer before it sends to GitHub (GitHub에 올리기 전에 답을 기다립니다) | The person presses **Answer about the account** and says yes only if the account shown is theirs. Do not answer for them |
| saving stopped (저장 멈춤) | Free disk space, press **Try again**, restart the computer if that fails. Reading and using keys still works |

keyref never pushes by force. Two computers that changed the same key: the later value is used, the other is kept, and the key shows "Two values". The person picks one with **Pick which to keep**.

### `.held` files

A sync that was cut off can leave `<record>.json.held` in `sync-kept/<number>/` in the data folder (`~/Library/Application Support/keyref`). **It may be the only good copy of a value. Do not delete or move it before you know which copy is broken.** The records are locked, so you may handle the files. Ask the person before step 3 or 4 changes anything.

1. Copy both folders out of the data folder:
   ```
   cp -R ~/Library/Application\ Support/keyref/sync-kept ~/keyref-sync-kept-backup
   cp -R ~/Library/Application\ Support/keyref/vault/records ~/keyref-records-backup
   ```
2. Ask the person whether a key they did **not** delete is missing on the screen. None missing: the held copy is the broken one, go to step 4. One missing: go to step 3.
3. For each held file, test the record of the same name:
   ```
   cd ~/Library/Application\ Support/keyref
   python3 -m json.tool vault/records/<name>.json > /dev/null; echo $?
   ```
   Not `0`: the record is broken. Put the held copy back: `mv sync-kept/<number>/<name>.json.held vault/records/<name>.json`. The value is back within 60 seconds.
   `0`: do not overwrite it. It may be the record of a deleted key. Go to step 5.
4. Delete that `.held` file. The mark goes away at the next sync.
5. Not sure: leave everything and keep the copies from step 1. Sync goes on, only the mark stays.

## Update and remove

**Update.** The person backs up, downloads the new ZIP from https://github.com/trhezilnuk-git/keyref, runs `bash install.sh` in it, then restarts Terminal and the AI program. Data and the initial key do not change. If the install fails, the old program stays. In a cloned folder, `git pull --ff-only` replaces the ZIP.

**Turn off start at login.** `launchctl bootout gui/$(id -u)/com.keyref.daemon`, then `rm ~/Library/LaunchAgents/com.keyref.daemon.plist`. keyref still starts when a command needs it. `bun run install-app` turns it on again.

**Remove.** There is no uninstall command. `INSTALL.html#remove-steps` has the order. What stays after it, and you can clean up when the person asks:

- In each project: `KEYREF_TOKEN` in `.env`, the keyref parts of `.mcp.json`, `.claude/settings.json`, `AGENTS.md` and `CLAUDE.md`.
- In `~/.zshrc`: the line marked `# keyref-install`. Its copy is `<file>.keyref-backup-<date>`.
- In `~/.local/bin`: `gh` and `bun`, if the installer put them there and nothing else uses them. Also `~/.bun`.
- `~/.local/state/keyref-install`: a note of the installer. It holds no keys.
- Only from an older installer: the credential lines of `gh auth setup-git` in `~/.gitconfig`, if nothing else uses them, and an app folder `~/keyref`. Check that folder for the person's own changes first.

On Windows, see [Windows](#windows).

## Limits to tell the person

keyref lowers accidental exposure. It is not a wall against a harmful program.

- A harmful program under the same user can read approved keys while keyref is unlocked.
- A command you run gets the value. `keyref run` masks its output, but not a value the command encodes or writes to a file. Do not give a key to a command you do not trust.
- The write hook misses values of small letters only, and digits only under 24 characters. Store those with `vault_store`.
- Deleting a key in keyref leaves locked copies in git history and backup files. A leaked key must be cancelled where it came from.
- A key given in chat stays in the chat history. keyref marks it as exposed. The person gets a new one where it came from.
- Someone has both the initial key and a backup file or the GitHub repository: every value, old ones too, can be read. All keys must be replaced.
- **Copy to clipboard** clears after 30 seconds, only while the screen is open.
- A sync cut off at the wrong moment can bring back a deleted key once. Delete it again.
- A data folder path that makes `daemon.sock` longer than 103 bytes cannot work. Set `KEYREF_HOME` to a short folder.
- keyref asks for the initial key on its screen every 90 days. On the computer where the vault was made, the first time is after 7 days; on one that got the vault from GitHub or a backup file, after 90 days. It can be put off a day at a time for 14 days. After that it is asked, and can be skipped, each time a key is added. `keyref status` shows the date in `key check:`.

## What not to do

- Do not ask for, print, log or store a raw value. The reference is the thing you keep.
- Do not run `keyref setup`, `keyref open` (targets `home`, `unlock`, `setup`; `--reset-access` replaces the web access key), or `keyref init` for the user. Those need the user (initial key, password, or a browser approval).
- Do not drive the browser on the keyref screen. A browser tool can capture the password field. Tell the user to open it themselves.
- Do not approve, unlock, or type a password or the initial key. Approving is the user's action on the screen.
- Do not put a secret in a file, in memory, or in a command line. `keyref hook pre-write` denies that. Use `vault_store` and write the reference.
- Do not read `.env` or a credentials file to harvest values. `vault_scan_file` first. It returns line, name, kind and length only.
- Do not retry `denied`, and do not run a denied `keyref run` again. One denial is consumed when read; the next try would ask again. Stop. `denied` is the user's own answer, not your error. Tell them in one line: "You declined `<ref>`, so I did not use it. Say so if you want to approve it."
- Do not pass a `keyref run` command on if it does not match `keyref run --ref "NAME=keyref://service/name?mcp=keyref" -- <명령>`. The server already refuses a bad shape (`unavailable`).

## Paste into CLAUDE.md or AGENTS.md

Copy one box, the one in your language. Each box is the `## keyref` heading and 5 bullet lines, 6 lines in all.

```
## keyref
- A secret in chat: call vault_store. Keep keyref://<service>/<name>?mcp=keyref. Never print, log or store the raw value.
- A file that may hold secrets: vault_scan_file before reading it, then vault_register.
- A key you do not have: vault_search, then vault_request_input. A keyref:// reference: vault_use, then run the returned command.
- An app needs keys at run time: vault_use with addToProject, then keyref run -- <command>.
- Do not run keyref setup, keyref open, keyref init, or the keyref browser screen for the user.
```

Same text in Korean:

```
## keyref
- 채팅에 비밀이 오면 vault_store를 부른다. keyref://<service>/<name>?mcp=keyref 만 남긴다. 원문은 출력·기록·저장하지 않는다.
- 비밀이 든 파일은 읽기 전에 vault_scan_file을 쓰고, 이어서 vault_register를 쓴다.
- 아직 없는 키는 vault_search 다음 vault_request_input. keyref:// 를 만나면 vault_use 후 받은 명령을 실행한다.
- 앱이 실행 때 키가 필요하면 addToProject로 vault_use 한 뒤 keyref run -- <명령>을 쓴다.
- keyref setup, keyref open, keyref init과 keyref 화면은 사용자 대신 실행하거나 조작하지 않는다.
```
