#!/bin/bash
# keyref installer and checker for macOS (design A, D139). Run it in the keyref folder:
#   bash install.sh [--check] [--yes] [--lang ko|en] [--help]
# Works with the bash 3.2 that macOS ships. No sudo. Safe to run again: a step that is done is skipped.
# It never asks for, reads or prints the initial key, a password or a token (no `gh auth token`).
# GitHub is a choice: no login, account or repository is needed. The app is built from the folder of this script (a ZIP or a clone; its
# address is not read). The repository of the data is the one the app keeps: it is only looked at here, never made, changed or filled.
# Interface and step names: see the table in the comment above each step_* function.
set -u
unset ${!GIT_@} # variables of the caller (a git hook sets some) would point git at another repository

# ---- pinned official releases ------------------------------------------------------------------------------------------
# gh: https://github.com/cli/cli/releases (gh_<version>_checksums.txt), Bun: https://github.com/oven-sh/bun/releases
# (SHASUMS256.txt of bun-v<version>). The hashes below were also computed by hand on the downloaded files.
GH_VERSION="2.108.0"
GH_SHA256_ARM64="1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509"
GH_SHA256_X64="6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4"
BUN_VERSION="1.3.12"
BUN_SHA256_ARM64="6c4bb87dd013ed1a8d6a16e357a3d094959fd5530b4d7061f7f3680c3c7cea1c"
BUN_SHA256_X64="0f58c53a3e7947f1e626d2f8d285f97c14b7cadcca9c09ebafc0ae9d35b58c3d"
GH_URL_BASE="https://github.com/cli/cli/releases/download/v${GH_VERSION}"
BUN_URL_BASE="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"
MIN_MACOS_MAJOR=13
MIN_DISK_MB=2048
STEPS=8
PATH_MARK="# keyref-install"
LAUNCH_LABEL="com.keyref.daemon"
APP_WAIT_SECS=${KEYREF_INSTALL_APP_WAIT:-10}

# ---- system tools: absolute paths (the test copy of this script changes only these lines) ----
awk() { /usr/bin/awk "$@"; }
sed() { /usr/bin/sed "$@"; }
grep() { /usr/bin/grep "$@"; }
tr() { /usr/bin/tr "$@"; }
head() { /usr/bin/head "$@"; }
tail() { /usr/bin/tail "$@"; }
cat() { /bin/cat "$@"; }
mkdir() { /bin/mkdir "$@"; }
mv() { /bin/mv "$@"; }
rm() { /bin/rm "$@"; }
chmod() { /bin/chmod "$@"; }
readlink() { /usr/bin/readlink "$@"; }
mktemp() { /usr/bin/mktemp "$@"; }
date() { /bin/date "$@"; }
df() { /bin/df "$@"; }
sleep() { /bin/sleep "$@"; }
dirname() { /usr/bin/dirname "$@"; }
basename() { /usr/bin/basename "$@"; }
id() { /usr/bin/id "$@"; }
unzip() { /usr/bin/unzip "$@"; }
shasum() { /usr/bin/shasum "$@"; }
curl() { /usr/bin/curl "$@"; }
uname() { /usr/bin/uname "$@"; }
sw_vers() { /usr/bin/sw_vers "$@"; }
defaults() { /usr/bin/defaults "$@"; }
codesign() { /usr/bin/codesign "$@"; }
launchctl() { /bin/launchctl "$@"; }
xcode-select() { /usr/bin/xcode-select "$@"; }
# ---- end of system tools ----

# ---- messages: one table, key.lang=text, the same keys in both languages (a test compares them) ---------------------------
_messages() {
  cat <<'MSGS'
title.install.ko=keyref 설치 (macOS)
title.install.en=keyref install (macOS)
title.check.ko=keyref 점검
title.check.en=keyref check
step.mac.ko=macOS 확인
step.mac.en=macOS check
step.git.ko=git
step.git.en=git
step.tools.ko=gh와 Bun
step.tools.en=gh and Bun
step.login.ko=GitHub 로그인
step.login.en=GitHub login
step.repo.ko=비공개 저장소
step.repo.en=Private repository
step.app.ko=앱 설치
step.app.en=App install
step.path.ko=PATH 등록
step.path.en=PATH setup
step.check.ko=점검과 첫 설정
step.check.en=Check and first setup
res.done.ko=됨
res.done.en=done
res.already.ko=이미 됨
res.already.en=already done
res.skipped.ko=건너뜀
res.skipped.en=skipped
res.failed.ko=실패
res.failed.en=failed
res.working.ko=진행 중
res.working.en=working
lvl.ok.ko=됨
lvl.ok.en=ok
lvl.warn.ko=주의
lvl.warn.en=warn
lvl.problem.ko=문제
lvl.problem.en=problem
lbl.why.ko=이유:
lbl.why.en=Why:
lbl.todo.ko=할 일:
lbl.todo.en=To do:
lbl.fix.ko=해결:
lbl.fix.en=Fix:
lbl.guide.ko=안내서 %s절 (INSTALL.html)
lbl.guide.en=Guide section %s (INSTALL.html)
rerun.ko=고친 뒤 같은 명령을 다시 실행하세요: bash install.sh
rerun.en=After fixing it, run the same command again: bash install.sh
interrupted.ko=중단했습니다. 같은 명령을 다시 실행하면 이어서 진행합니다.
interrupted.en=Stopped. Run the same command again to continue.
usage.ko=사용법: bash install.sh [--check] [--yes] [--lang ko|en]\n  --check  점검만 합니다(아무것도 바꾸지 않습니다)\n  --yes    처음 확인에 예로 답합니다\n  --lang   안내 언어(ko 또는 en). 없으면 Mac의 언어
usage.en=Usage: bash install.sh [--check] [--yes] [--lang ko|en]\n  --check  only check (changes nothing)\n  --yes    answer yes to the first question\n  --lang   language (ko or en); default is the Mac language
badopt.ko=알 수 없는 옵션입니다: %s
badopt.en=Unknown option: %s
plan.head.ko=이 컴퓨터에서 바꾸는 일:
plan.head.en=What will change on this computer:
plan.git.ko=- Apple 명령줄 도구(git)를 설치합니다. macOS 창이 열립니다.
plan.git.en=- Install Apple's command line tools (git). A macOS window opens.
plan.gh.ko=- gh %s: 공식 배포에서 받아 SHA-256을 확인한 뒤 ~/.local/bin에 둡니다.
plan.gh.en=- Download gh %s from the official release, check its SHA-256, and put it in ~/.local/bin.
plan.bun.ko=- Bun %s: 공식 배포에서 받아 SHA-256을 확인한 뒤 ~/.local/bin에 둡니다.
plan.bun.en=- Download Bun %s from the official release, check its SHA-256, and put it in ~/.local/bin.
plan.app.ko=- keyref 앱을 만들어 %s에 설치하고, 로그인할 때 자동 시작하도록 등록하고, ~/.local/bin/keyref 링크를 만듭니다.
plan.app.en=- Build the keyref app and install it in %s, register it to start at login, and link ~/.local/bin/keyref.
plan.path.ko=- %s 끝에 PATH 한 줄을 더합니다(먼저 사본을 둡니다).
plan.path.en=- Add one PATH line to the end of %s (a copy is kept first).
plan.ask.ko=계속할까요? [y/N]
plan.ask.en=Continue? [y/N]
plan.declined.ko=아무것도 바꾸지 않고 멈췄습니다.
plan.declined.en=Stopped. Nothing was changed.
plan.needyes.ko=답을 받을 수 없습니다(터미널이 아닙니다). 위 목록을 확인한 뒤 --yes를 붙여 다시 실행하세요.
plan.needyes.en=No answer can be read (this is not a terminal). Check the list above, then run again with --yes.
mac.detail.ko=macOS %s, %s
mac.detail.en=macOS %s, %s
mac.notmac.why.ko=이 스크립트는 macOS 전용입니다(지금: %s).
mac.notmac.why.en=This script is for macOS only (this is: %s).
mac.notmac.todo.ko=Mac에서 실행하세요. Windows는 README.md의 Windows 절을 보세요.
mac.notmac.todo.en=Run it on a Mac. For Windows see the Windows section of README.md.
mac.chip.why.ko=지원하지 않는 칩입니다: %s.
mac.chip.why.en=This chip is not supported: %s.
mac.chip.todo.ko=Apple 칩(arm64)과 Intel(x86_64)만 지원합니다.
mac.chip.todo.en=Only Apple silicon (arm64) and Intel (x86_64) are supported.
mac.old.why.ko=macOS %s는 너무 낮습니다(13 이상이 필요합니다).
mac.old.why.en=macOS %s is too old (13 or newer is needed).
mac.old.todo.ko=시스템 설정에서 macOS를 업데이트하세요.
mac.old.todo.en=Update macOS in System Settings.
mac.disk.why.ko=디스크 여유가 %s MB뿐입니다(2048 MB 이상이 필요합니다).
mac.disk.why.en=Only %s MB of disk space is free (2048 MB or more is needed).
mac.disk.todo.ko=휴지통이나 다운로드 폴더를 비워 공간을 만드세요.
mac.disk.todo.en=Free some space, for example empty the Trash or the Downloads folder.
mac.folder.why.ko=이 폴더는 keyref 코드가 아닙니다: %s
mac.folder.why.en=This folder is not the keyref code: %s
mac.folder.todo.ko=받은 keyref 폴더 안에서 bash install.sh를 실행하세요.
mac.folder.todo.en=Run bash install.sh inside the keyref folder you downloaded.
git.installing.why.ko=git이 없어 Apple 명령줄 도구 설치 창을 열었습니다.
git.installing.why.en=git is missing, so the installer window of Apple's command line tools was opened.
git.installing.todo.ko=열린 창에서 설치를 끝내세요(몇 분 걸립니다).
git.installing.todo.en=Finish the installation in that window (it takes a few minutes).
git.broken.why.ko=git이 있지만 실행되지 않습니다.
git.broken.why.en=git exists but does not run.
git.broken.todo.ko=터미널에서 git --version을 실행해 나오는 안내를 따르세요.
git.broken.todo.en=Run git --version in the terminal and follow what it says.
tools.detail.ko=gh %s, Bun %s
tools.detail.en=gh %s, Bun %s
tools.download.why.ko=%s 배포 파일을 받지 못했습니다.
tools.download.why.en=Could not download the %s release file.
tools.download.todo.ko=인터넷 연결을 확인하세요(회사 망이면 github.com에 접근할 수 있는지 확인하세요).
tools.download.todo.en=Check your internet connection (on a company network, check that github.com is reachable).
tools.hash.why.ko=%s 배포 파일의 SHA-256이 이 스크립트에 적힌 값과 다릅니다. 받은 파일을 지웠고 아무것도 설치하지 않았습니다.
tools.hash.why.en=The SHA-256 of the %s release file does not match the value written in this script. The file was deleted and nothing was installed.
tools.hash.todo.ko=잠시 뒤 다시 실행해 보세요. 같은 오류가 반복되면 멈추고 알려 주세요. 이 스크립트나 배포 파일이 바뀌었을 수 있습니다.
tools.hash.todo.en=Try again in a little while. If it repeats, stop and report it: this script or the release file may have been changed.
tools.zip.why.ko=%s 압축 파일의 내용이 예상과 다릅니다.
tools.zip.why.en=The contents of the %s archive are not what was expected.
tools.zip.todo.ko=아무것도 설치하지 않았습니다. 잠시 뒤 다시 실행해 보세요.
tools.zip.todo.en=Nothing was installed. Try again in a little while.
tools.exists.why.ko=%s에 파일이 이미 있지만 쓸 수 없습니다. 덮어쓰지 않습니다.
tools.exists.why.en=A file already exists at %s but it does not work. It will not be overwritten.
tools.exists.todo.ko=그 파일을 직접 확인하거나 다른 곳으로 옮긴 뒤 다시 실행하세요.
tools.exists.todo.en=Check that file yourself or move it somewhere else, then run again.
tools.broken.why.ko=설치한 %s가 실행되지 않거나 버전이 다릅니다.
tools.broken.why.en=The %s that was installed does not run or has a different version.
tools.broken.todo.ko=~/.local/bin의 그 파일을 지우고 다시 실행하세요.
tools.broken.todo.en=Remove that file from ~/.local/bin and run again.
tools.bunold.why.ko=Bun %s(%s)는 필요한 %s보다 낮습니다.
tools.bunold.why.en=Bun %s (%s) is older than the required %s.
tools.bunold.todo.ko=%s upgrade 로 올리거나 그 파일을 지운 뒤 다시 실행하세요.
tools.bunold.todo.en=Upgrade it with %s upgrade, or remove it, then run again.
tools.fetching.ko=받는 중: %s %s
tools.fetching.en=Downloading: %s %s
login.detail.ko=계정 %s
login.detail.en=account %s
login.skipped.ko=선택입니다. GitHub에도 둘 때만 로그인합니다
login.skipped.en=optional: sign in only to keep your data on GitHub too
repo.skipped.ko=선택입니다. 데이터는 이 컴퓨터에 저장합니다. GitHub에도 두려면 %s
repo.skipped.en=optional: your data is kept on this computer. To keep it on GitHub too: %s
repo.notgithub.why.ko=데이터를 올릴 주소가 GitHub 주소가 아닙니다.
repo.notgithub.why.en=The address your data goes to is not a GitHub address.
repo.credentials.why.ko=원격 주소에 비밀번호나 토큰이 들어 있습니다. 그 값은 여기 표시하지 않습니다.
repo.credentials.why.en=The remote address has a password or token in it. That value is not shown here.
repo.owner.why.ko=데이터를 올릴 저장소(%s)는 로그인한 계정(%s)의 저장소가 아닙니다.
repo.owner.why.en=The repository your data goes to (%s) is not one of the signed-in account (%s).
repo.owner.todo.ko=다른 계정으로 로그인했다면 gh auth switch 를 실행하세요. 아니면 앱의 설정 › GitHub 백업에서 본인 계정의 비공개 저장소로 주소를 바꾸세요.
repo.owner.todo.en=If you signed in with another account, run gh auth switch. If not, open Settings › GitHub backup in the app and change the address to a private repository of your own account.
repo.missing.why.ko=GitHub에 %s 저장소가 없거나 이 계정에 보이지 않습니다.
repo.missing.why.en=The repository %s does not exist on GitHub, or this account cannot see it.
repo.missing.todo.ko=gh repo create %s --private 으로 만든 뒤 앱의 설정 › GitHub 백업에 그 주소를 넣으세요. 다른 계정으로 로그인했다면 gh auth switch 를 실행하세요.
repo.missing.todo.en=Create it with gh repo create %s --private, then put its address in Settings › GitHub backup in the app. If you signed in with another account, run gh auth switch.
repo.private.why.ko=데이터를 올릴 저장소 %s의 공개 범위가 %s입니다. keyref는 비공개(PRIVATE)만 허용합니다.
repo.private.why.en=The visibility of repository %s, where your data goes, is %s. keyref only accepts PRIVATE.
repo.write.why.ko=저장소 %s에 쓸 권한이 없습니다(권한: %s).
repo.write.why.en=You cannot write to repository %s (permission: %s).
repo.gherror.why.ko=GitHub에서 저장소 %s를 확인하지 못했습니다.
repo.gherror.why.en=Could not check the repository %s on GitHub.
app.bun.why.ko=bun install이 실패했습니다.
app.bun.why.en=bun install failed.
app.bun.todo.ko=인터넷 연결을 확인하고 cd "%s" && bun install --frozen-lockfile --ignore-scripts 를 직접 실행해 오류를 보세요.
app.bun.todo.en=Check your internet connection and run cd "%s" && bun install --frozen-lockfile --ignore-scripts yourself to see the error.
app.build.why.ko=앱 설치(bun run install-app)가 실패했습니다. 이미 설치된 앱이 있으면 그대로 남아 있습니다.
app.build.why.en=The app install (bun run install-app) failed. An app that was already installed is left as it was.
app.build.todo.ko=위 오류를 읽고 고친 뒤 다시 실행하세요.
app.build.todo.en=Read the error above, fix it, then run again.
path.detail.ko=%s에 한 줄 더함, 사본: %s
path.detail.en=one line added to %s, copy: %s
path.detailnew.ko=%s를 만들고 한 줄 더함
path.detailnew.en=%s created with one line
path.already.ko=%s가 이미 ~/.local/bin을 PATH에 더합니다
path.already.en=%s already adds ~/.local/bin to PATH
path.failed.why.ko=%s를 고치지 못했습니다.
path.failed.why.en=Could not change %s.
path.failed.todo.ko=그 파일 끝에 export PATH="$HOME/.local/bin:$PATH" 줄을 직접 더하세요.
path.failed.todo.en=Add the line export PATH="$HOME/.local/bin:$PATH" to the end of that file yourself.
check.problems.why.ko=점검에서 문제 %s건을 찾았습니다.
check.problems.why.en=The check found %s problem(s).
check.problems.todo.ko=위 해결 명령을 따라 한 뒤 bash install.sh --check 로 다시 보세요.
check.problems.todo.en=Follow the fix commands above, then look again with bash install.sh --check.
check.detail.ko=문제 없음, 주의 %s건
check.detail.en=no problems, %s warning(s)
check.setup.ko=첫 설정 화면을 엽니다. 최초 키는 화면에서만 보이고 여기에는 나오지 않습니다.
check.setup.en=Opening the first setup screen. The initial key is shown on the screen only, never here.
check.setupdone.ko=이미 설정된 컴퓨터입니다. 설정 화면은 열지 않습니다.
check.setupdone.en=This computer is already set up. The setup screen is not opened.
check.summary.ko=점검 결과: 문제 %s건, 주의 %s건
check.summary.en=Check result: %s problem(s), %s warning(s)
check.notinstalled.ko=아직 설치하지 않은 컴퓨터입니다. 위 문제는 bash install.sh 하나로 해결됩니다.
check.notinstalled.en=keyref is not installed on this computer yet. bash install.sh alone fixes the problems above.
row.version.ko=프로그램 버전
row.version.en=Program version
row.login.ko=GitHub 로그인
row.login.en=GitHub login
row.repo.ko=저장소
row.repo.en=Repository
row.exe.ko=실행 파일과 서명
row.exe.en=Program file and signature
row.link.ko=keyref 명령 연결
row.link.en=keyref command link
row.path.ko=PATH
row.path.en=PATH
row.autostart.ko=자동 시작
row.autostart.en=Start at login
row.app.ko=앱 응답과 화면
row.app.en=App and screen
row.setup.ko=설정
row.setup.en=Setup
row.sync.ko=동기화
row.sync.en=Sync
chk.version.ok.ko=keyref %s (커밋 %s)
chk.version.ok.en=keyref %s (commit %s)
chk.version.nocommit.ko=keyref %s
chk.version.nocommit.en=keyref %s
chk.version.missing.ko=keyref 앱이 설치되어 있지 않습니다.
chk.version.missing.en=The keyref app is not installed.
fix.rerun.ko=bash install.sh
fix.rerun.en=bash install.sh
chk.login.ok.ko=계정 %s
chk.login.ok.en=account %s
chk.login.none.ko=로그인하지 않음(선택입니다. GitHub에도 둘 때만 필요합니다)
chk.login.none.en=not signed in (optional: needed only to keep your data on GitHub too)
chk.login.out.ko=GitHub에 로그인되어 있지 않습니다(또는 로그인이 만료되었습니다).
chk.login.out.en=Not signed in to GitHub (or the login has expired).
chk.login.nogh.ko=gh가 없습니다.
chk.login.nogh.en=gh is not installed.
fix.login.out.ko=gh auth login --web
fix.login.out.en=gh auth login --web
chk.repo.ok.ko=%s, 비공개, 쓰기 가능
chk.repo.ok.en=%s, private, writable
chk.repo.none.ko=쓰지 않음(선택입니다. 데이터는 이 컴퓨터에만 있습니다)
chk.repo.none.en=not used (optional: your data is on this computer only)
chk.login.offline.ko=인터넷에 연결되지 않아 로그인을 확인하지 못했습니다.
chk.login.offline.en=Could not check the login because there is no internet connection.
chk.repo.offline.ko=인터넷에 연결되지 않아 저장소를 확인하지 못했습니다.
chk.repo.offline.en=Could not check the repository because there is no internet connection.
fix.offline.ko=bash install.sh --check
fix.offline.en=bash install.sh --check
chk.repo.nologin.ko=로그인되어 있지 않아 저장소를 확인하지 못했습니다.
chk.repo.nologin.en=Could not check the repository because you are not signed in.
fix.repo.notgithub.ko=git -C "%s" remote -v
fix.repo.notgithub.en=git -C "%s" remote -v
repo.credentials.todo.ko=git -C "%s" remote set-url origin https://github.com/%s.git 을 실행하세요. 그다음 gh auth login --web 으로 로그인한 뒤 bash install.sh --check 를 다시 실행하세요.
repo.credentials.todo.en=Run git -C "%s" remote set-url origin https://github.com/%s.git. Then sign in with gh auth login --web and run bash install.sh --check again.
fix.repo.private.ko=gh repo edit %s --visibility private --accept-visibility-change-consequences
fix.repo.private.en=gh repo edit %s --visibility private --accept-visibility-change-consequences
fix.repo.write.ko=저장소 쓰기 권한이 있는 계정으로 로그인하거나 저장소 주인에게 쓰기 권한을 요청하세요
fix.repo.write.en=Sign in with an account that can write to the repository, or ask the owner of the repository for write access
fix.repo.gherror.ko=gh auth status
fix.repo.gherror.en=gh auth status
chk.exe.ok.ko=%s, 서명 확인됨
chk.exe.ok.en=%s, signature verified
chk.exe.missing.ko=설치된 실행 파일이 없습니다.
chk.exe.missing.en=The installed program file is missing.
chk.exe.badsig.ko=실행 파일의 서명이 맞지 않습니다.
chk.exe.badsig.en=The signature of the program file is not valid.
fix.exe.ko=cd "%s" && bun run install-app
fix.exe.en=cd "%s" && bun run install-app
chk.link.ok.ko=%s 가 앱을 가리킵니다
chk.link.ok.en=%s points to the app
chk.link.missing.ko=%s 링크가 없습니다.
chk.link.missing.en=The link %s is missing.
chk.link.foreign.ko=%s 가 keyref 앱을 가리키지 않습니다(그대로 둡니다).
chk.link.foreign.en=%s does not point to the keyref app (it is left alone).
fix.link.missing.ko=mkdir -p ~/.local/bin && ln -s "%s" ~/.local/bin/keyref
fix.link.missing.en=mkdir -p ~/.local/bin && ln -s "%s" ~/.local/bin/keyref
fix.link.foreign.ko=ls -l ~/.local/bin/keyref
fix.link.foreign.en=ls -l ~/.local/bin/keyref
chk.path.ok.ko=%s 가 ~/.local/bin을 PATH에 더하고, 이 터미널에도 있습니다
chk.path.ok.en=%s adds ~/.local/bin to PATH, and this terminal has it
chk.path.noprofile.ko=%s 에 ~/.local/bin을 PATH에 더하는 줄이 없습니다(새 터미널에서 keyref를 찾지 못합니다).
chk.path.noprofile.en=%s has no line that adds ~/.local/bin to PATH (new terminals will not find keyref).
fix.path.noprofile.ko=echo 'export PATH="$HOME/.local/bin:$PATH" # keyref-install' >> %s
fix.path.noprofile.en=echo 'export PATH="$HOME/.local/bin:$PATH" # keyref-install' >> %s
chk.path.session.ko=%s 에는 줄이 있지만 이 터미널에는 아직 적용되지 않았습니다.
chk.path.session.en=%s has the line, but this terminal does not have it yet.
fix.path.session.ko=source %s
fix.path.session.en=source %s
chk.autostart.ok.ko=켜짐(com.keyref.daemon)
chk.autostart.ok.en=on (com.keyref.daemon)
chk.autostart.noplist.ko=자동 시작 등록(com.keyref.daemon)이 없습니다.
chk.autostart.noplist.en=The start-at-login entry (com.keyref.daemon) is missing.
chk.autostart.notloaded.ko=자동 시작 파일은 있지만 지금 켜져 있지 않습니다.
chk.autostart.notloaded.en=The start-at-login file exists but is not loaded now.
fix.autostart.notloaded.ko=launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.keyref.daemon.plist (bun run install-app 과 둘 중 하나만 실행합니다)
fix.autostart.notloaded.en=launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.keyref.daemon.plist (run only one of this and bun run install-app)
chk.app.ok.ko=실행 중. 화면: %s
chk.app.ok.en=running. Screen: %s
chk.app.off.ko=앱이 꺼져 있습니다(점검은 앱을 켜지 않습니다).
chk.app.off.en=The app is not running (the check does not start it).
chk.app.noanswer.ko=앱이 응답하지 않습니다.
chk.app.noanswer.en=The app does not answer.
chk.app.noweb.ko=화면이 시작되지 않았습니다. 다른 프로그램이 포트 47653을 쓰고 있을 수 있습니다.
chk.app.noweb.en=The screen did not start. Another program may be using port 47653.
fix.app.off.ko=keyref status
fix.app.off.en=keyref status
fix.app.noweb.ko=lsof -nP -iTCP:47653 -sTCP:LISTEN
fix.app.noweb.en=lsof -nP -iTCP:47653 -sTCP:LISTEN
chk.setup.ok.ko=설정되어 있습니다(%s)
chk.setup.ok.en=Set up (%s)
chk.setup.locked.ko=설정되어 있습니다. 지금은 잠겨 있습니다.
chk.setup.locked.en=Set up. It is locked now.
chk.setup.unlocked.ko=설정되어 있습니다. 지금은 열려 있습니다.
chk.setup.unlocked.en=Set up. It is unlocked now.
chk.setup.need.ko=이 컴퓨터는 아직 설정하지 않았습니다.
chk.setup.need.en=This computer is not set up yet.
chk.setup.unknown.ko=앱이 꺼져 있어 확인하지 못했습니다.
chk.setup.unknown.en=Could not check because the app is not running.
fix.setup.need.ko=keyref setup
fix.setup.need.en=keyref setup
chk.sync.ok.ko=%s
chk.sync.ok.en=%s
chk.sync.before.ko=첫 설정을 마치면 시작합니다.
chk.sync.before.en=Starts after the first setup.
chk.sync.local.ko=이 컴퓨터에만 저장합니다.
chk.sync.local.en=Kept on this computer only.
chk.sync.synced.ko=동기화되어 있습니다.
chk.sync.synced.en=Synced.
chk.sync.pending.ko=동기화 대기 중입니다. 앱이 이어서 올립니다.
chk.sync.pending.en=Waiting to sync. The app sends the changes by itself.
chk.sync.rollback.ko=기록이 되돌려짐
chk.sync.rollback.en=history went back
chk.sync.corrupt.ko=기록이 손상됨
chk.sync.corrupt.en=history is damaged
chk.sync.stuck.ko=동기화가 멈춤
chk.sync.stuck.en=sync is stuck
chk.sync.offline.ko=오프라인입니다. 연결되면 자동으로 이어집니다.
chk.sync.offline.en=Offline. Syncing continues by itself when the connection is back.
chk.sync.auth.ko=올리기를 멈췄습니다(GitHub 로그인이나 저장소 확인을 통과하지 못했습니다). 이유는 앱의 설정 › GitHub 백업에 있습니다.
chk.sync.auth.en=Uploading has stopped (the GitHub login or the check of the repository failed). The reason is in Settings › GitHub backup in the app.
chk.sync.public.ko=저장소가 공개라서 동기화하지 않습니다.
chk.sync.public.en=Sync is stopped because the repository is public.
chk.sync.other.ko=동기화 문제: %s
chk.sync.other.en=Sync problem: %s
chk.sync.unknown.ko=앱이 꺼져 있어 확인하지 못했습니다.
chk.sync.unknown.en=Could not check because the app is not running.
MSGS
}

MSGS_TABLE=""
LANG_SEL="en"

# t KEY -> the text in the chosen language (empty when there is none)
t() {
  printf '%s\n' "$MSGS_TABLE" | awk -v k="$1.$LANG_SEL=" 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }'
}
# fmt KEY [args...] -> formatted text without a line break
# a value that came from a repository, a remote or a file name is shown without control characters (bytes of Korean letters stay)
# C0 and DEL as bytes, then the UTF-8 C1 characters (U+0080..U+009F, C2 80..C2 9F, security review U2); Korean and other text stay
# hide_userinfo: what someone put before @ in an address (https://user:token@host) is never printed (security review T1). Every user:secret@ and
# every user part of an http(s), git or ftp(s) address becomes ***; an ssh name such as git@github.com stays readable.
hide_userinfo() {
  LC_ALL=C sed -E -e 's#://[^/@[:space:]]*:[^/@[:space:]]*@#://***@#g' -e 's#(https?|git|ftps?)://[^/@[:space:]]+@#\1://***@#g'
}
# every argument of a message goes through here (fmt): no control characters, no user information of an address
clean_text() { printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177' | LC_ALL=C sed $'s/\xc2[\x80-\x9f]//g' | hide_userinfo; }
fmt() {
  local key=$1 f n a1="" a2="" a3="" a4=""
  shift
  n=$#
  [ "$n" -ge 1 ] && a1=$(clean_text "$1")
  [ "$n" -ge 2 ] && a2=$(clean_text "$2")
  [ "$n" -ge 3 ] && a3=$(clean_text "$3")
  [ "$n" -ge 4 ] && a4=$(clean_text "$4")
  f=$(t "$key")
  [ -n "$f" ] || f=$key
  # shellcheck disable=SC2059
  case $n in
    0) printf -- "$f" ;;
    1) printf -- "$f" "$a1" ;;
    2) printf -- "$f" "$a1" "$a2" ;;
    3) printf -- "$f" "$a1" "$a2" "$a3" ;;
    *) printf -- "$f" "$a1" "$a2" "$a3" "$a4" ;;
  esac
}
say() { fmt "$@"; printf '\n'; }

# ---- small helpers ---------------------------------------------------------------------------------------------------
lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }

version_ge() { # $1 >= $2 for dotted numbers
  local a=$1 b=$2 x y
  while [ -n "$a" ] || [ -n "$b" ]; do
    x=${a%%.*}
    y=${b%%.*}
    x=${x//[!0-9]/}
    y=${y//[!0-9]/}
    [ -n "$x" ] || x=0
    [ -n "$y" ] || y=0
    [ "$x" -gt "$y" ] && return 0
    [ "$x" -lt "$y" ] && return 1
    case "$a" in *.*) a=${a#*.} ;; *) a="" ;; esac
    case "$b" in *.*) b=${b#*.} ;; *) b="" ;; esac
  done
  return 0
}

detect_lang() {
  local first=""
  first=$(defaults read -g AppleLanguages 2>/dev/null | awk 'NR == 2' | tr -d ' ",')
  [ -n "$first" ] || first=${LC_ALL:-${LANG:-}}
  case "$first" in ko*) printf 'ko' ;; *) printf 'en' ;; esac
}

TMP_DIR=""
cleanup() { if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi; }

step_line() { # n key result [detail]
  local detail=""
  [ -n "${4:-}" ] && detail=" ($4)"
  printf '[%s/%s] %s … %s%s\n' "$1" "$STEPS" "$(t "step.$2")" "$3" "$detail"
}
done_line() { step_line "$1" "$2" "$(t res.done)" "${3:-}"; }
already_line() { step_line "$1" "$2" "$(t res.already)" "${3:-}"; }
skipped_line() { step_line "$1" "$2" "$(t res.skipped)" "${3:-}"; }
working_line() { step_line "$1" "$2" "$(t res.working)" "${3:-}"; }

args_fmt() { # key, newline-separated args (an arg never holds a newline)
  local key=$1 list=$2 a1="" a2="" a3="" n=0 line f count
  while IFS= read -r line; do
    n=$((n + 1))
    case $n in 1) a1=$line ;; 2) a2=$line ;; 3) a3=$line ;; esac
  done <<EOF
$list
EOF
  # the number of arguments is the number of conversions in the format: printf would repeat the format otherwise
  f=$(t "$key")
  count=$(printf '%s' "$f" | awk '{ n = gsub(/%s/, "&"); print n }')
  case "$count" in
    0) fmt "$key" ;;
    1) fmt "$key" "$a1" ;;
    2) fmt "$key" "$a1" "$a2" ;;
    *) fmt "$key" "$a1" "$a2" "$a3" ;;
  esac
}

# stop N STEPKEY REASONKEY [why args] -- [todo args]: shows the failed step, why, what to do, and ends with code 1
stop() {
  local n=$1 skey=$2 rk=$3 why="" todo="" side=why arg
  shift 3
  for arg in "$@"; do
    if [ "$arg" = "--" ] && [ "$side" = why ]; then side=todo; continue; fi
    if [ "$side" = why ]; then why="$why$arg"$'\n'; else todo="$todo$arg"$'\n'; fi
  done
  # a todo without its own arguments takes the ones of the why
  [ -n "$todo" ] || todo=$why
  step_line "$n" "$skey" "$(t res.failed)"
  printf '  %s %s\n' "$(t lbl.why)" "$(args_fmt "$rk.why" "$why")"
  printf '  %s %s\n' "$(t lbl.todo)" "$(args_fmt "$rk.todo" "$todo")"
  say rerun
  exit 1
}

confirm() { # formatted prompt -> 0 yes, 1 no, 2 no answer can be read
  [ "$ASSUME_YES" = 1 ] && return 0
  local ans=""
  printf '%s ' "$1"
  if ! IFS= read -r ans; then
    printf '\n'
    return 2
  fi
  case "$ans" in y | Y | yes | YES | Yes | 예 | 네) return 0 ;; esac
  return 1
}

RL_OUT=""
run_limited() { # seconds cmd... -> RL_OUT holds the output; returns the exit code, 124 when it had to be ended
  local secs=$1 pid rc wd file="$TMP_DIR/limited.out"
  shift
  "$@" >"$file" 2>&1 </dev/null &
  pid=$!
  (
    i=0
    while [ "$i" -lt "$secs" ]; do
      sleep 1
      kill -0 "$pid" 2>/dev/null || exit 0
      i=$((i + 1))
    done
    kill "$pid" 2>/dev/null
  ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid" 2>/dev/null
  rc=$?
  kill "$wd" 2>/dev/null
  wait "$wd" 2>/dev/null
  [ "$rc" -ge 128 ] && rc=124
  RL_OUT=$(cat "$file" 2>/dev/null)
  return "$rc"
}

# ---- state of the machine, read only ----------------------------------------------------------------------------------
DATA_DIR=""
EXE=""
LINK=""
STATE_FILE=""
ACCOUNT=""
CHIP=""
PLIST=""
SCRIPT_DIR=""
BUN=""
ORIG_PATH=""

init_paths() {
  DATA_DIR=${KEYREF_HOME:-$HOME/Library/Application Support/keyref}
  EXE="$DATA_DIR/app/keyref"
  LINK="$HOME/.local/bin/keyref"
  VAULT_DIR="$DATA_DIR/vault"
  STATE_FILE="$HOME/.local/state/keyref-install/app"
  PLIST="$HOME/Library/LaunchAgents/$LAUNCH_LABEL.plist"
}

shell_profile() { # the file a new terminal of this user's shell reads for PATH
  case "$(basename "${SHELL:-/bin/zsh}")" in
    bash) if [ -f "$HOME/.bash_profile" ] || [ ! -f "$HOME/.bashrc" ]; then printf '%s' "$HOME/.bash_profile"; else printf '%s' "$HOME/.bashrc"; fi ;;
    *) printf '%s' "$HOME/.zshrc" ;;
  esac
}
profile_files() {
  case "$(basename "${SHELL:-/bin/zsh}")" in
    bash) printf '%s\n' "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile" "$HOME/.bashrc" ;;
    *) printf '%s\n' "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc" ;;
  esac
}
path_profile_with_line() { # prints the first profile file that adds ~/.local/bin to PATH
  local f
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    if grep -E '^[^#]*\.local/bin' "$f" >/dev/null 2>&1; then
      printf '%s' "$f"
      return 0
    fi
  done <<EOF
$(profile_files)
EOF
  return 1
}

gh_works() { gh --version >/dev/null 2>&1; }
bun_version_of() { "$1" --version 2>/dev/null | head -1 | tr -d '[:space:]'; }
find_bun() { # sets BUN to a bun that is new enough; returns 1 when there is none
  local cand v
  for cand in "$(command -v bun 2>/dev/null)" "$HOME/.local/bin/bun" "$HOME/.bun/bin/bun"; do
    [ -n "$cand" ] && [ -x "$cand" ] || continue
    v=$(bun_version_of "$cand")
    if [ -n "$v" ] && version_ge "$v" "$BUN_VERSION"; then
      BUN=$cand
      return 0
    fi
  done
  return 1
}
signed_in() { ACCOUNT=$(gh auth status >/dev/null 2>&1 && gh api user --jq .login 2>/dev/null) && [ -n "$ACCOUNT" ]; } # sets ACCOUNT
# offline: GitHub cannot be reached at all (a name that does not resolve, no connection, a timeout), whatever gh says about the login
offline() {
  curl --proto =https --silent --max-time 10 --output /dev/null https://api.github.com/zen >/dev/null 2>&1
  case $? in 5 | 6 | 7 | 28 | 35 | 52 | 56) return 0 ;; esac
  return 1
}

# has_userinfo URL: the address carries a login (https://user:token@host, https://token@host). The same rule as hasCredentials in
# src/sync.ts: only the plain ssh://git@host/... user is allowed; git@host:path has no :// and is not checked. Nothing is printed.
has_userinfo() {
  local found
  found=$(printf '%s' "$1" | LC_ALL=C sed -nE 's|^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)@.*|\1 \2|p' | head -1)
  [ -n "$found" ] || return 1
  [ "$(lower "${found%% *}") ${found#* }" != "ssh git" ]
}
parse_origin() { # url -> OWNER/NAME of a GitHub address, or return 1
  local p
  case "$1" in
    https://github.com/*) p=${1#https://github.com/} ;;
    git@github.com:*) p=${1#git@github.com:} ;;
    ssh://git@github.com/*) p=${1#ssh://git@github.com/} ;;
    *) return 1 ;;
  esac
  p=${p%/}
  p=${p%.git}
  case "$p" in */*/* | */ | /* | "") return 1 ;; esac
  case "$p" in */*) printf '%s' "$p" ;; *) return 1 ;; esac
}

# ---- the repository of the data: the one the app keeps, read only. The address of the code folder is never looked at -------------------
VAULT_DIR=""
vault_origin() { git --git-dir="$VAULT_DIR/.git" config --get remote.origin.url 2>/dev/null; } # --git-dir: never a repository around the folder
# data_repo -> OWNER/NAME the app wrote down (remote.json), else the address of the vault folder; 1 when the data is on this computer only
data_repo() {
  local slug="" origin
  slug=$(sed -n 's/.*"repo"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DATA_DIR/remote.json" 2>/dev/null | head -1)
  origin=$(vault_origin) || origin=""
  [ -n "$slug$origin" ] || return 1
  # a login in the address is cut off before the address is read
  [ -n "$slug" ] || slug=$(parse_origin "$(printf '%s' "$origin" | sed -E 's|^https?://[^/]*@|https://|')")
  printf '%s' "$slug"
}

R_VIS=""
R_PERM=""
repo_lookup() { # OWNER/NAME -> 0 found (R_VIS R_PERM set), 1 missing, 2 could not check
  local out rc
  out=$(gh repo view "$1" --json visibility,viewerPermission --jq '.visibility + " " + .viewerPermission' 2>&1)
  rc=$?
  if [ "$rc" -eq 0 ]; then
    set -- $out
    R_VIS=${1:-}
    R_PERM=${2:-}
    return 0
  fi
  case "$out" in *"Could not resolve to a Repository"* | *"HTTP 404"* | *"Not Found"*) return 1 ;; esac
  return 2
}

R_CODE=""
# repo_assess SLUG: is it a private repository of the signed-in account, with write access? Sets R_CODE:
# ok | notgithub | credentials | owner | missing | private | write | gherror
repo_assess() {
  local slug=$1
  R_VIS=""
  R_PERM=""
  if has_userinfo "$(vault_origin)"; then R_CODE=credentials; return 0; fi
  if [ -z "$slug" ]; then R_CODE=notgithub; return 0; fi
  if [ "$(lower "${slug%%/*}")" != "$(lower "$ACCOUNT")" ]; then R_CODE=owner; return 0; fi
  repo_lookup "$slug"
  case $? in
    1) R_CODE=missing; return 0 ;;
    2) R_CODE=gherror; return 0 ;;
  esac
  if [ "$R_VIS" != "PRIVATE" ]; then R_CODE=private; return 0; fi
  case "$R_PERM" in ADMIN | MAINTAIN | WRITE) ;; *) R_CODE=write; return 0 ;; esac
  R_CODE=ok
}

# code_id: names the code in the folder of this script: the commit of a clone (nothing when a file was changed), zip-<hash of the files>
# for a folder without git. A repository around the folder does not count: its commit says nothing about the code.
code_id() {
  local id
  if [ -e "$SCRIPT_DIR/.git" ]; then
    [ -z "$(git -C "$SCRIPT_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ] || return 1
    git -C "$SCRIPT_DIR" rev-parse HEAD 2>/dev/null
    return
  fi
  [ -d "$TMP_DIR/id/.git" ] || git init -q "$TMP_DIR/id" >/dev/null 2>&1 || return 1
  git --git-dir="$TMP_DIR/id/.git" --work-tree="$SCRIPT_DIR" -C "$SCRIPT_DIR" add -A . >/dev/null 2>&1 || return 1
  id=$(git --git-dir="$TMP_DIR/id/.git" write-tree 2>/dev/null) && printf 'zip-%s' "$id"
}
app_current() { # 0 when the installed app was built from the code that is in this folder now
  local id
  [ -x "$EXE" ] && [ -f "$STATE_FILE" ] || return 1
  id=$(code_id) && [ -n "$id" ] && [ "$(cat "$STATE_FILE" 2>/dev/null)" = "$SCRIPT_DIR|$id" ]
}

# ---- step 1: macOS --------------------------------------------------------------------------------------------------------
step_mac() {
  local os arch ver major free
  os=$(uname -s 2>/dev/null)
  [ "$os" = "Darwin" ] || stop 1 mac mac.notmac "$os"
  arch=$(uname -m 2>/dev/null)
  case "$arch" in
    arm64) CHIP=arm64 ;;
    x86_64) CHIP=x64 ;;
    *) stop 1 mac mac.chip "$arch" ;;
  esac
  ver=$(sw_vers -productVersion 2>/dev/null)
  major=${ver%%.*}
  case "$major" in '' | *[!0-9]*) major=0 ;; esac
  [ "$major" -ge "$MIN_MACOS_MAJOR" ] || stop 1 mac mac.old "$ver"
  free=$(df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }')
  case "$free" in '' | *[!0-9]*) free=0 ;; esac
  [ "$free" -ge "$MIN_DISK_MB" ] || stop 1 mac mac.disk "$free"
  if ! { [ -f "$SCRIPT_DIR/package.json" ] && grep '"name"[[:space:]]*:[[:space:]]*"keyref"' "$SCRIPT_DIR/package.json" >/dev/null 2>&1; }; then
    stop 1 mac mac.folder "$SCRIPT_DIR"
  fi
  done_line 1 mac "$(fmt mac.detail "$ver" "$arch")"
}

# ---- the plan: what changes on this computer, shown once, asked once ---------------------------------------------------------
plan_and_confirm() {
  local items="" profile rc
  profile=$(shell_profile)
  git --version >/dev/null 2>&1 || items="$items$(say plan.git)"$'\n'
  gh_works || items="$items$(say plan.gh "$GH_VERSION")"$'\n'
  find_bun || items="$items$(say plan.bun "$BUN_VERSION")"$'\n'
  app_current || items="$items$(say plan.app "$DATA_DIR/app")"$'\n'
  path_profile_with_line >/dev/null || items="$items$(say plan.path "$profile")"$'\n'
  [ -n "$items" ] || return 0
  say plan.head
  printf '%s' "$items"
  confirm "$(fmt plan.ask)"
  rc=$?
  case $rc in
    0) return 0 ;;
    2) say plan.needyes; exit 1 ;;
    *) say plan.declined; exit 1 ;;
  esac
}

# ---- step 2: git -----------------------------------------------------------------------------------------------------------
step_git() {
  local v
  if v=$(git --version 2>/dev/null); then
    already_line 2 git "${v#git version }"
    return 0
  fi
  if xcode-select -p >/dev/null 2>&1; then
    stop 2 git git.broken
  fi
  xcode-select --install >/dev/null 2>&1
  stop 2 git git.installing
}

# ---- step 3: gh and Bun ---------------------------------------------------------------------------------------------------------
# fetch_tool NAME URL SHA ENTRY DEST -> 0, or 10 download, 11 hash, 12 archive contents
fetch_tool() {
  local name=$1 url=$2 want=$3 entry=$4 dest=$5 zip got list unpacked
  zip="$TMP_DIR/$name.zip"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 2 --connect-timeout 20 --max-time 900 --output "$zip" "$url" || return 10
  got=$(shasum -a 256 "$zip" 2>/dev/null | awk '{ print $1 }')
  if [ "$got" != "$want" ]; then
    rm -f "$zip"
    return 11
  fi
  list=$(unzip -Z1 "$zip" 2>/dev/null) || return 12
  # no absolute path and no ".." anywhere in the archive, and the one file we take must be in it
  if printf '%s\n' "$list" | grep -E '(^/|(^|/)\.\.(/|$))' >/dev/null 2>&1; then return 12; fi
  printf '%s\n' "$list" | grep -Fx -- "$entry" >/dev/null 2>&1 || return 12
  mkdir -p "$(dirname "$dest")" || return 12
  # unpacked inside the temp folder of this run (made by mktemp -d, ours alone), then moved: a link planted next to dest is never followed
  unpacked="$TMP_DIR/$name.unpacked"
  unzip -p "$zip" "$entry" >"$unpacked" 2>/dev/null || { rm -f "$unpacked"; return 12; }
  chmod 755 "$unpacked"
  # never over an existing file or link
  if [ -e "$dest" ] || [ -L "$dest" ]; then rm -f "$unpacked"; return 12; fi
  mv -n "$unpacked" "$dest" 2>/dev/null
  rm -f "$unpacked"
  [ -f "$dest" ] && [ ! -L "$dest" ] && [ -x "$dest" ] || return 12
  return 0
}
fetch_or_stop() { # NAME URL SHA ENTRY DEST
  local name=$1 rc
  fetch_tool "$@"
  rc=$?
  case $rc in
    0) return 0 ;;
    10) stop 3 tools tools.download "$name" ;;
    11) stop 3 tools tools.hash "$name" ;;
    *) stop 3 tools tools.zip "$name" ;;
  esac
}
step_tools() {
  local ghsha bunsha bunarch gharch changed=0 v dest
  case "$CHIP" in
    arm64) ghsha=$GH_SHA256_ARM64; bunsha=$BUN_SHA256_ARM64; gharch=arm64; bunarch=aarch64 ;;
    *) ghsha=$GH_SHA256_X64; bunsha=$BUN_SHA256_X64; gharch=amd64; bunarch=x64 ;;
  esac
  if ! gh_works; then
    dest="$HOME/.local/bin/gh"
    if [ -e "$dest" ] || [ -L "$dest" ]; then stop 3 tools tools.exists "$dest"; fi
    working_line 3 tools
    say tools.fetching gh "$GH_VERSION"
    fetch_or_stop gh "$GH_URL_BASE/gh_${GH_VERSION}_macOS_${gharch}.zip" "$ghsha" "gh_${GH_VERSION}_macOS_${gharch}/bin/gh" "$dest"
    v=$("$dest" --version 2>/dev/null | head -1)
    case "$v" in *"$GH_VERSION"*) ;; *) rm -f "$dest"; stop 3 tools tools.broken gh ;; esac
    changed=1
  fi
  if ! find_bun; then
    dest="$HOME/.local/bin/bun"
    if [ -e "$dest" ] || [ -L "$dest" ]; then
      stop 3 tools tools.bunold "$(bun_version_of "$dest")" "$dest" "$BUN_VERSION" -- "$dest"
    fi
    working_line 3 tools
    say tools.fetching Bun "$BUN_VERSION"
    fetch_or_stop Bun "$BUN_URL_BASE/bun-darwin-${bunarch}.zip" "$bunsha" "bun-darwin-${bunarch}/bun" "$dest"
    v=$(bun_version_of "$dest")
    [ "$v" = "$BUN_VERSION" ] || { rm -f "$dest"; stop 3 tools tools.broken Bun; }
    BUN=$dest
    changed=1
  fi
  v=$(fmt tools.detail "$(gh --version 2>/dev/null | head -1 | awk '{ print $3 }')" "$(bun_version_of "$BUN")")
  if [ "$changed" = 1 ]; then done_line 3 tools "$v"; else already_line 3 tools "$v"; fi
}

# ---- step 4: GitHub login (a choice: it is looked at, never asked for) ------------------------------------------------------------------
step_login() {
  if signed_in; then already_line 4 login "$(fmt login.detail "$ACCOUNT")"; else skipped_line 4 login "$(t login.skipped)"; fi
}

# ---- step 5: the private repository of the data (a choice: the person makes it and gives its address to the app) ------------------------
step_repo() {
  local slug
  if slug=$(data_repo); then
    already_line 5 repo "$(clean_text "$slug")" # step 8 looks at it
  else
    skipped_line 5 repo "$(fmt repo.skipped "$(fmt lbl.guide "$(guide_of repo)")")"
  fi
}

# ---- step 6: the app ---------------------------------------------------------------------------------------------------------------------
step_app() {
  if app_current; then
    already_line 6 app "$EXE"
    return 0
  fi
  working_line 6 app
  (cd "$SCRIPT_DIR" && "$BUN" install --frozen-lockfile --ignore-scripts) || stop 6 app app.bun "$SCRIPT_DIR"
  (cd "$SCRIPT_DIR" && PATH="$(dirname "$BUN"):$PATH" "$BUN" run install-app) || stop 6 app app.build
  mkdir -p "$(dirname "$STATE_FILE")" && printf '%s|%s\n' "$SCRIPT_DIR" "$(code_id)" >"$STATE_FILE"
  done_line 6 app "$EXE"
}

# ---- step 7: PATH ---------------------------------------------------------------------------------------------------------------------------
step_path() {
  local file line found backup
  if found=$(path_profile_with_line); then
    already_line 7 path "$(fmt path.already "$found")"
    return 0
  fi
  file=$(shell_profile)
  line="export PATH=\"\$HOME/.local/bin:\$PATH\" $PATH_MARK"
  if [ -f "$file" ]; then
    backup="$file.keyref-backup-$(date +%Y%m%d%H%M%S)"
    # the copy is the owner's alone and never wider than the file itself (a profile can hold secrets)
    (umask 077; cat "$file" >"$backup") || stop 7 path path.failed "$file"
    [ -w "$file" ] || chmod 400 "$backup"
    {
      [ -s "$file" ] && [ -n "$(tail -c1 "$file")" ] && printf '\n'
      printf '%s\n' "$line"
    } >>"$file" || stop 7 path path.failed "$file"
    done_line 7 path "$(fmt path.detail "$file" "$backup")"
  else
    printf '%s\n' "$line" >"$file" || stop 7 path path.failed "$file"
    done_line 7 path "$(fmt path.detailnew "$file")"
  fi
}

# ---- the check ---------------------------------------------------------------------------------------------------------------------------------
CHK_PROBLEMS=0
CHK_WARNS=0
STATUS_RC=1
STATUS_OUT=""
STATUS_RUNNING=0

guide_of() { # row id -> section of INSTALL.html
  case "$1" in
    login | repo) printf '7' ;;
    setup) printf '3' ;;
    app | sync) printf '10' ;;
    *) printf '2' ;;
  esac
}
row() { # id level detail [fix]
  local id=$1 level=$2 detail=$3 fix=${4:-}
  case "$level" in problem) CHK_PROBLEMS=$((CHK_PROBLEMS + 1)) ;; warn) CHK_WARNS=$((CHK_WARNS + 1)) ;; esac
  printf '  [%s] %s: %s\n' "$(t "lvl.$level")" "$(t "row.$id")" "$detail"
  if [ "$level" != ok ]; then
    [ -z "$fix" ] || printf '      %s %s\n' "$(t lbl.fix)" "$fix"
    printf '      %s\n' "$(fmt lbl.guide "$(guide_of "$id")")"
  fi
}
daemon_running() {
  local pid
  [ -f "$DATA_DIR/daemon.lock" ] || return 1
  pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$DATA_DIR/daemon.lock" 2>/dev/null | head -1)
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}
status_field() { printf '%s\n' "$STATUS_OUT" | sed -n "s/^$1: *//p" | head -1; }
exe_fix() { if app_current; then fmt fix.exe "$SCRIPT_DIR"; else t fix.rerun; fi; } # install-app needs the packages the install put here
keyref_bin() { if [ -x "$LINK" ]; then printf '%s' "$LINK"; else printf '%s' "$EXE"; fi; }

check_all() {
  local slug="" has_repo=0 no_net=0 pkgver commit web state sync problem prof off_fix
  CHK_PROBLEMS=0
  CHK_WARNS=0
  if slug=$(data_repo); then has_repo=1; fi
  # the app is asked only when it already runs: the check never starts it
  STATUS_RUNNING=0
  STATUS_RC=1
  STATUS_OUT=""
  if [ -x "$EXE" ] && daemon_running; then
    STATUS_RUNNING=1
    run_limited 15 "$(keyref_bin)" status
    STATUS_RC=$?
    STATUS_OUT=$RL_OUT
  fi
  # version
  if [ -x "$EXE" ]; then
    pkgver=$(printf '%s\n' "$STATUS_OUT" | sed -n 's/^keyref //p' | head -1)
    [ -n "$pkgver" ] || pkgver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SCRIPT_DIR/package.json" 2>/dev/null | head -1)
    commit=$(sed -n 's/.*|\([0-9a-f]\{7\}\)[0-9a-f]*$/\1/p' "$STATE_FILE" 2>/dev/null) # what the app was built from; none for a ZIP
    if [ -n "$commit" ]; then row version ok "$(fmt chk.version.ok "$pkgver" "$commit")"; else row version ok "$(fmt chk.version.nocommit "$pkgver")"; fi
  else
    row version problem "$(fmt chk.version.missing)" "$(t fix.rerun)"
  fi
  # login and repository: without a repository of the data neither is needed
  if signed_in; then
    row login ok "$(fmt chk.login.ok "$ACCOUNT")"
  elif [ "$has_repo" = 0 ]; then
    row login ok "$(t chk.login.none)"
  elif ! gh_works; then
    row login warn "$(fmt chk.login.nogh)" "$(t fix.rerun)"
  elif offline; then
    no_net=1
    row login warn "$(fmt chk.login.offline)" "$(t fix.offline)"
  else
    row login warn "$(fmt chk.login.out)" "$(t fix.login.out)"
  fi
  if [ "$has_repo" = 0 ]; then
    row repo ok "$(t chk.repo.none)"
  elif [ "$no_net" = 1 ]; then
    row repo warn "$(fmt chk.repo.offline)" "$(t fix.offline)"
  elif [ -z "$ACCOUNT" ]; then
    row repo warn "$(fmt chk.repo.nologin)" "$(t fix.login.out)"
  else
    repo_assess "$slug"
    case "$R_CODE" in
      ok) row repo ok "$(fmt chk.repo.ok "$slug")" ;;
      notgithub) row repo problem "$(fmt repo.notgithub.why)" "$(fmt fix.repo.notgithub "$VAULT_DIR")" ;;
      credentials) row repo problem "$(t repo.credentials.why)" "$(fmt repo.credentials.todo "$VAULT_DIR" "${slug:-$ACCOUNT/keyref-data}")" ;;
      owner) row repo problem "$(fmt repo.owner.why "$slug" "$ACCOUNT")" "$(t repo.owner.todo)" ;;
      missing) row repo problem "$(fmt repo.missing.why "$slug")" "$(fmt repo.missing.todo "$slug")" ;;
      private) row repo problem "$(fmt repo.private.why "$slug" "$R_VIS")" "$(fmt fix.repo.private "$slug")" ;;
      write) row repo problem "$(fmt repo.write.why "$slug" "$R_PERM")" "$(t fix.repo.write)" ;;
      *) row repo problem "$(fmt repo.gherror.why "$slug")" "$(t fix.repo.gherror)" ;;
    esac
  fi
  # program file and signature
  if [ ! -x "$EXE" ]; then
    row exe problem "$(fmt chk.exe.missing)" "$(exe_fix)"
  elif codesign -v "$EXE" >/dev/null 2>&1; then
    row exe ok "$(fmt chk.exe.ok "$EXE")"
  else
    row exe problem "$(fmt chk.exe.badsig)" "$(exe_fix)"
  fi
  # command link
  if [ -L "$LINK" ] && readlink "$LINK" | grep 'app/keyref$' >/dev/null 2>&1; then
    row link ok "$(fmt chk.link.ok "$LINK")"
  elif [ -e "$LINK" ] || [ -L "$LINK" ]; then
    row link warn "$(fmt chk.link.foreign "$LINK")" "$(t fix.link.foreign)"
  else
    row link problem "$(fmt chk.link.missing "$LINK")" "$(fmt fix.link.missing "$EXE")"
  fi
  # PATH of a new terminal (the shell files) and of this one
  if prof=$(path_profile_with_line); then
    case ":$ORIG_PATH:" in
      *":$HOME/.local/bin:"*) row path ok "$(fmt chk.path.ok "$prof")" ;;
      *) row path warn "$(fmt chk.path.session "$prof")" "$(fmt fix.path.session "$prof")" ;;
    esac
  else
    prof=$(shell_profile)
    row path problem "$(fmt chk.path.noprofile "$prof")" "$(fmt fix.path.noprofile "$prof")"
  fi
  # start at login
  if [ ! -f "$PLIST" ]; then
    row autostart problem "$(fmt chk.autostart.noplist)" "$(exe_fix)"
  elif launchctl list "$LAUNCH_LABEL" >/dev/null 2>&1; then
    row autostart ok "$(fmt chk.autostart.ok)"
  else
    row autostart warn "$(fmt chk.autostart.notloaded)" "$(t fix.autostart.notloaded)"
  fi
  # the app: answer, screen, setup, sync
  if [ "$STATUS_RUNNING" = 0 ]; then
    # keyref is not on this computer yet: `keyref status` would not run, and the install row above already has the fix
    off_fix=$(t fix.app.off)
    [ -x "$(keyref_bin)" ] || off_fix=
    row app warn "$(fmt chk.app.off)" "$off_fix"
    row setup warn "$(fmt chk.setup.unknown)" "$off_fix"
    row sync warn "$(fmt chk.sync.unknown)" "$off_fix"
  elif [ "$STATUS_RC" -ne 0 ]; then
    row app problem "$(fmt chk.app.noanswer)" "$(t fix.app.off)"
    row setup warn "$(fmt chk.setup.unknown)" "$(t fix.app.off)"
    row sync warn "$(fmt chk.sync.unknown)" "$(t fix.app.off)"
  else
    web=$(status_field web)
    state=$(status_field state)
    sync=$(status_field sync)
    case "$web" in
      http*) row app ok "$(fmt chk.app.ok "$web")" ;;
      *) row app problem "$(fmt chk.app.noweb)" "$(t fix.app.noweb)" ;;
    esac
    case "$state" in
      setup-required) row setup warn "$(fmt chk.setup.need)" "$(t fix.setup.need)" ;;
      locked) row setup ok "$(fmt chk.setup.locked)" ;;
      unlocked) row setup ok "$(fmt chk.setup.unlocked)" ;;
      *) row setup ok "$(fmt chk.setup.ok "$state")" ;;
    esac
    problem=$(printf '%s' "$sync" | sed -n 's/.*(\(.*\)).*/\1/p')
    case "$state:$problem:$sync" in
      setup-required:*) row sync ok "$(fmt chk.sync.before)" ;;
      *::synced | *::pending)
        if [ "$has_repo" = 0 ]; then row sync ok "$(t chk.sync.local)"
        elif [ "$sync" = synced ]; then row sync ok "$(t chk.sync.synced)"
        else row sync ok "$(t chk.sync.pending)"
        fi
        ;;
      *::*) row sync ok "$(fmt chk.sync.ok "${sync:-?}")" ;;
      *:rollback:*) row sync problem "$(fmt chk.sync.other "$(t chk.sync.rollback)")" "$(t fix.app.off)" ;;
      *:corrupt:*) row sync problem "$(fmt chk.sync.other "$(t chk.sync.corrupt)")" "$(t fix.app.off)" ;;
      *:stuck:*) row sync problem "$(fmt chk.sync.other "$(t chk.sync.stuck)")" "$(t fix.app.off)" ;;
      *:offline:*) row sync warn "$(fmt chk.sync.offline)" "$(t fix.app.off)" ;;
      # signed out is a choice, so it is no problem; signed in, the app refused the repository
      *:auth:*) row sync "$([ -n "$ACCOUNT" ] && printf problem || printf warn)" "$(fmt chk.sync.auth)" "$(t fix.login.out)" ;;
      *:public-repo:*) row sync problem "$(fmt chk.sync.public)" "$(fmt fix.repo.private "$slug")" ;;
      *) row sync problem "$(fmt chk.sync.other "$problem")" "$(t fix.app.off)" ;;
    esac
  fi
}

# After the install the app starts by itself at login registration; give it a moment, and ask once if it does not (a keyref call starts it).
ensure_app_running() {
  local i=0
  while ! daemon_running; do
    i=$((i + 1))
    [ "$i" -le "$APP_WAIT_SECS" ] || break
    sleep 1
  done
  daemon_running && return 0
  [ -x "$EXE" ] || return 0
  run_limited 20 "$(keyref_bin)" status
  i=0
  while ! daemon_running && [ "$i" -lt 5 ]; do
    i=$((i + 1))
    sleep 1
  done
  return 0
}

step_check() {
  local state
  working_line 8 check
  ensure_app_running
  check_all
  if [ "$CHK_PROBLEMS" -gt 0 ]; then
    stop 8 check check.problems "$CHK_PROBLEMS"
  fi
  state=$(status_field state)
  if [ "$STATUS_RUNNING" = 1 ] && [ "$state" = "setup-required" ]; then
    say check.setup
    "$(keyref_bin)" setup
    done_line 8 check "$(fmt check.detail "$CHK_WARNS")"
  else
    [ "$STATUS_RUNNING" = 1 ] && say check.setupdone
    done_line 8 check "$(fmt check.detail "$CHK_WARNS")"
  fi
}

# ---- main ----------------------------------------------------------------------------------------------------------------------------------------
main() {
  local mode=install bad="" lang_opt="" help=0 bad_lang=0
  ASSUME_YES=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) mode=check ;;
      --yes | -y) ASSUME_YES=1 ;;
      --lang) shift; lang_opt=${1:-} ;;
      --lang=*) lang_opt=${1#--lang=} ;;
      --help | -h) help=1 ;;
      *) bad=$1 ;;
    esac
    [ $# -gt 0 ] && shift
  done
  MSGS_TABLE=$(_messages)
  case "$lang_opt" in
    ko | en) LANG_SEL=$lang_opt ;;
    "") LANG_SEL=$(detect_lang) ;;
    *) LANG_SEL=$(detect_lang); bad_lang=1 ;;
  esac
  if [ "$bad_lang" = 1 ]; then say badopt "--lang $lang_opt"; say usage; exit 2; fi
  if [ -n "$bad" ]; then say badopt "$bad"; say usage; exit 2; fi
  if [ "$help" = 1 ]; then say usage; exit 0; fi
  [ -n "${HOME:-}" ] || { printf 'HOME is not set\n' >&2; exit 1; }
  SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)
  ORIG_PATH=$PATH
  PATH="$PATH:$HOME/.local/bin"
  init_paths
  TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/keyref-install.XXXXXX") || { printf 'cannot make a temporary folder\n' >&2; exit 1; }
  trap cleanup EXIT
  trap 'printf "\n%s\n" "$(t interrupted)"; exit 130' INT TERM

  if [ "$mode" = check ]; then
    say title.check
    check_all
    say check.summary "$CHK_PROBLEMS" "$CHK_WARNS"
    [ -x "$EXE" ] || say check.notinstalled
    [ "$CHK_PROBLEMS" -eq 0 ]
    exit $?
  fi

  say title.install
  step_mac
  plan_and_confirm
  step_git
  step_tools
  step_login
  step_repo
  step_app
  step_path
  step_check
  exit 0
}

main "$@"
