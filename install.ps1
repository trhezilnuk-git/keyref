# keyref installer and checker for Windows 10 (1809 or newer) and Windows 11, for the PowerShell 5.1 that Windows ships.
# Run it in the keyref folder:
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-Check] [-Yes] [-Lang ko|en]
# -ExecutionPolicy Bypass counts for that one run: no setting of Windows is changed. No administrator rights. Safe to run again: it
# builds the app from the folder of this script and puts it in place of the old one; the data stays.
# It never asks for, reads or prints the initial key, a password or a token. GitHub is a choice: no login and no repository is needed.
# This file is UTF-8 with a byte order mark: without the mark PowerShell 5.1 reads the Korean text wrongly.
param(
  [switch]$Check, # only look, change nothing
  [switch]$Yes, # answer yes to the first question
  [switch]$AllowAdmin, # go on in an administrator window; -Yes alone does not
  [ValidateSet('', 'ko', 'en')][string]$Lang = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # the progress bar of PowerShell 5.1 makes a download many times slower

# ---- pinned official releases ----
# Bun: https://github.com/oven-sh/bun/releases (SHASUMS256.txt of bun-v<version>). The baseline build also runs on a processor without AVX2.
# MinGit: https://github.com/git-for-windows/git/releases, the small git that Git for Windows makes for other programs to use. The hashes
# below were also computed by hand on the downloaded files.
$BunVersion = '1.3.12'
$BunUrl = "https://github.com/oven-sh/bun/releases/download/bun-v$BunVersion/bun-windows-x64-baseline.zip"
$BunSha256 = '2d3d5f88a95943563f56f3643c8f4e2422261018f6d915329bb2fb33f7256ba2'
$GitVersion = '2.56.1.2'
$GitUrl = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-$GitVersion-64-bit.zip"
$GitSha256 = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28'
$MinGitVersion = '2.28' # keyref runs `git init -b`
$MinWindowsBuild = 17763 # Windows 10 1809, the oldest one Bun supports
$MinWindowsArmBuild = 22000 # Windows 11: the first one that runs x64 programs on an ARM processor
$MinDiskMb = 2048
$Steps = 5
$WebPort = 47653

# ---- messages: key.lang=text. A key that install.sh has too has the same words there (a test compares them) ----
$MessageTable = @'
title.install.ko=keyref 설치 (Windows)
title.install.en=keyref install (Windows)
title.check.ko=keyref 점검
title.check.en=keyref check
step.win.ko=Windows 확인
step.win.en=Windows check
step.git.ko=git
step.git.en=git
step.bun.ko=Bun
step.bun.en=Bun
step.app.ko=앱 설치
step.app.en=App install
step.check.ko=점검과 첫 설정
step.check.en=Check and first setup
res.done.ko=됨
res.done.en=done
res.already.ko=이미 됨
res.already.en=already done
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
win.rerun.ko=고친 뒤 같은 명령을 다시 실행하세요: powershell -ExecutionPolicy Bypass -File install.ps1
win.rerun.en=After fixing it, run the same command again: powershell -ExecutionPolicy Bypass -File install.ps1
win.admin.why.ko=관리자 창입니다. 여기서 실행하면 git, Bun, keyref가 관리자 권한으로 돕니다. keyref에는 관리자 권한이 필요 없습니다.
win.admin.why.en=This is an administrator window. git, Bun and keyref would run with administrator rights here, and keyref does not need them.
win.admin.todo.ko=이 창을 닫고 보통 PowerShell 창을 여세요. 관리자 창만 열리는 계정이면 명령 끝에 -AllowAdmin을 붙이세요.
win.admin.todo.en=Close this window and open an ordinary PowerShell window. If your account only opens administrator windows, add -AllowAdmin at the end of the command.
win.sac.ko=주의: 스마트 앱 컨트롤이 켜져 있습니다. 이 컴퓨터에서 만드는 keyref.exe에는 서명이 없어 Windows가 실행을 막을 수 있습니다(README.md의 Windows 절).
win.sac.en=Warning: Smart App Control is on. The keyref.exe made on this computer has no signature, so Windows may block it (Windows section of README.md).
plan.head.ko=이 컴퓨터에서 바꾸는 일:
plan.head.en=What will change on this computer:
win.plan.git.ko=- git %s(MinGit): 공식 배포에서 받아 SHA-256을 확인한 뒤 %s에 둡니다. keyref가 키를 저장할 때 씁니다.
win.plan.git.en=- Download git %s (MinGit) from the official release, check its SHA-256, and put it in %s. keyref uses it to save your keys.
win.plan.bun.ko=- Bun %s: 공식 배포에서 받아 SHA-256을 확인한 뒤 %s에 둡니다.
win.plan.bun.en=- Download Bun %s from the official release, check its SHA-256, and put it in %s.
win.plan.app.ko=- keyref 앱을 만들어 %s에 설치하고, 로그인할 때 자동 시작하도록 등록하고, 사용자 PATH에 더합니다. 켜져 있던 keyref는 다시 시작합니다.
win.plan.app.en=- Build the keyref app and install it in %s, register it to start at login, and add it to your user PATH. A running keyref is restarted.
plan.ask.ko=계속할까요? [y/N]
plan.ask.en=Continue? [y/N]
plan.declined.ko=아무것도 바꾸지 않고 멈췄습니다.
plan.declined.en=Stopped. Nothing was changed.
win.plan.needyes.ko=답을 받을 수 없습니다. 위 목록을 확인한 뒤 -Yes를 붙여 다시 실행하세요.
win.plan.needyes.en=No answer can be read. Check the list above, then run again with -Yes.
win.old.why.ko=이 Windows(%s)에서는 쓸 수 없습니다. 64비트 Windows 10 1809 이상이 필요합니다(ARM은 Windows 11).
win.old.why.en=This Windows (%s) is not supported. 64-bit Windows 10 1809 or newer is needed (Windows 11 on ARM).
win.old.todo.ko=설정의 Windows 업데이트에서 새 버전으로 올리세요.
win.old.todo.en=Update it in Settings, Windows Update.
win.disk.why.ko=디스크 여유가 %s MB뿐입니다(2048 MB 이상이 필요합니다).
win.disk.why.en=Only %s MB of disk space is free (2048 MB or more is needed).
win.disk.todo.ko=휴지통이나 다운로드 폴더를 비워 공간을 만드세요.
win.disk.todo.en=Free some space, for example empty the Recycle Bin or the Downloads folder.
win.folder.why.ko=이 폴더는 keyref 코드가 아닙니다: %s
win.folder.why.en=This folder is not the keyref code: %s
win.folder.todo.ko=받은 ZIP의 압축을 모두 푼 뒤, install.ps1과 package.json이 보이는 폴더에서 실행하세요.
win.folder.todo.en=Extract the whole ZIP you downloaded, then run it in the folder that shows install.ps1 and package.json.
win.gitold.why.ko=git %s(%s)로는 keyref를 쓸 수 없습니다(2.28 이상이 필요합니다).
win.gitold.why.en=keyref cannot use git %s (%s); 2.28 or newer is needed.
win.gitold.todo.ko=https://gitforwindows.org 에서 새 git을 설치하고 새 PowerShell 창을 여세요.
win.gitold.todo.en=Install a new git from https://gitforwindows.org and open a new PowerShell window.
tools.download.why.ko=%s 배포 파일을 받지 못했습니다.
tools.download.why.en=Could not download the %s release file.
tools.download.todo.ko=인터넷 연결을 확인하세요(회사 망이면 github.com에 접근할 수 있는지 확인하세요).
tools.download.todo.en=Check your internet connection (on a company network, check that github.com is reachable).
tools.hash.why.ko=%s 배포 파일의 SHA-256이 이 스크립트에 적힌 값과 다릅니다. 받은 파일을 지웠고 아무것도 설치하지 않았습니다.
tools.hash.why.en=The SHA-256 of the %s release file does not match the value written in this script. The file was deleted and nothing was installed.
tools.hash.todo.ko=잠시 뒤 다시 실행해 보세요. 같은 오류가 반복되면 멈추고 알려 주세요. 이 스크립트나 배포 파일이 바뀌었을 수 있습니다.
tools.hash.todo.en=Try again in a little while. If it repeats, stop and report it: this script or the release file may have been changed.
tools.exists.why.ko=%s에 파일이 이미 있지만 쓸 수 없습니다. 덮어쓰지 않습니다.
tools.exists.why.en=A file already exists at %s but it does not work. It will not be overwritten.
tools.exists.todo.ko=그 파일을 직접 확인하거나 다른 곳으로 옮긴 뒤 다시 실행하세요.
tools.exists.todo.en=Check that file yourself or move it somewhere else, then run again.
win.place.why.ko=받은 %s의 압축을 풀거나 %s에 두지 못했습니다.
win.place.why.en=Could not unpack %s or put it in %s.
win.place.todo.ko=백신 프로그램이 파일을 검사하는 중일 수 있습니다. 잠시 뒤 다시 실행하세요.
win.place.todo.en=An antivirus program may still be checking the files. Run it again in a little while.
win.broken.why.ko=설치한 %s(%s)가 실행되지 않습니다.
win.broken.why.en=The %s that was installed (%s) does not run.
win.broken.todo.ko=Windows 보안이나 백신 프로그램이 막았는지 확인하세요. 회사 컴퓨터면 관리자에게 물어보세요.
win.broken.todo.en=Check whether Windows Security or an antivirus program blocked it. On a company computer, ask the administrator.
tools.fetching.ko=받는 중: %s %s
tools.fetching.en=Downloading: %s %s
app.bun.why.ko=bun install이 실패했습니다.
app.bun.why.en=bun install failed.
win.appbun.todo.ko=위 오류를 읽고 인터넷 연결을 확인하세요.
win.appbun.todo.en=Read the error above and check your internet connection.
app.build.why.ko=앱 설치(bun run install-app)가 실패했습니다. 이미 설치된 앱이 있으면 그대로 남아 있습니다.
app.build.why.en=The app install (bun run install-app) failed. An app that was already installed is left as it was.
app.build.todo.ko=위 오류를 읽고 고친 뒤 다시 실행하세요.
app.build.todo.en=Read the error above, fix it, then run again.
check.problems.why.ko=점검에서 문제 %s건을 찾았습니다.
check.problems.why.en=The check found %s problem(s).
win.problems.todo.ko=위 해결 방법을 따라 한 뒤 끝에 -Check를 붙여 다시 보세요.
win.problems.todo.en=Follow the fixes above, then look again with -Check at the end of the command.
check.detail.ko=문제 없음, 주의 %s건
check.detail.en=no problems, %s warning(s)
check.setup.ko=첫 설정 화면을 엽니다. 최초 키는 화면에서만 보이고 여기에는 나오지 않습니다.
check.setup.en=Opening the first setup screen. The initial key is shown on the screen only, never here.
check.setupdone.ko=이미 설정된 컴퓨터입니다. 설정 화면은 열지 않습니다.
check.setupdone.en=This computer is already set up. The setup screen is not opened.
win.newwindow.ko=keyref 명령은 새 PowerShell 창에서 쓸 수 있습니다.
win.newwindow.en=The keyref command works in a new PowerShell window.
check.summary.ko=점검 결과: 문제 %s건, 주의 %s건
check.summary.en=Check result: %s problem(s), %s warning(s)
row.version.ko=프로그램 버전
row.version.en=Program version
row.git.ko=git
row.git.en=git
row.login.ko=GitHub 로그인
row.login.en=GitHub login
row.repo.ko=저장소
row.repo.en=Repository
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
chk.version.missing.ko=keyref 앱이 설치되어 있지 않습니다.
chk.version.missing.en=The keyref app is not installed.
win.fix.rerun.ko=powershell -ExecutionPolicy Bypass -File install.ps1
win.fix.rerun.en=powershell -ExecutionPolicy Bypass -File install.ps1
win.git.missing.ko=git이 없거나 너무 낮습니다. git 없이는 첫 설정과 키 저장이 되지 않습니다.
win.git.missing.en=git is missing or too old. Without git the first setup and saving a key do not work.
win.login.ok.ko=로그인되어 있습니다
win.login.ok.en=signed in
chk.login.none.ko=로그인하지 않음(선택입니다. GitHub에도 둘 때만 필요합니다)
chk.login.none.en=not signed in (optional: needed only to keep your data on GitHub too)
chk.login.nogh.ko=gh가 없습니다.
chk.login.nogh.en=gh is not installed.
win.fix.gh.ko=https://cli.github.com 에서 gh를 설치하고 새 창에서 gh auth login --web 을 실행하세요
win.fix.gh.en=Install gh from https://cli.github.com, then run gh auth login --web in a new window
win.login.out.ko=GitHub에 로그인되어 있지 않거나, 인터넷에 연결되지 않아 확인하지 못했습니다.
win.login.out.en=Not signed in to GitHub, or it could not be checked because there is no internet connection.
fix.login.out.ko=gh auth login --web
fix.login.out.en=gh auth login --web
chk.repo.none.ko=쓰지 않음(선택입니다. 데이터는 이 컴퓨터에만 있습니다)
chk.repo.none.en=not used (optional: your data is on this computer only)
win.path.missing.ko=%s 폴더가 사용자 PATH에 없습니다(새 창에서 keyref를 찾지 못합니다).
win.path.missing.en=The folder %s is not in your user PATH (new windows will not find keyref).
win.autostart.on.ko=켜짐
win.autostart.on.en=on
win.autostart.missing.ko=자동 시작 등록이 없거나 이 앱을 가리키지 않습니다.
win.autostart.missing.en=The start-at-login entry is missing or does not point to this app.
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
win.fix.port.ko=Get-NetTCPConnection -LocalPort %s -State Listen | Select-Object OwningProcess
win.fix.port.en=Get-NetTCPConnection -LocalPort %s -State Listen | Select-Object OwningProcess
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
chk.sync.before.ko=첫 설정을 마치면 시작합니다.
chk.sync.before.en=Starts after the first setup.
chk.sync.local.ko=이 컴퓨터에만 저장합니다.
chk.sync.local.en=Kept on this computer only.
chk.sync.synced.ko=동기화되어 있습니다.
chk.sync.synced.en=Synced.
chk.sync.pending.ko=동기화 대기 중입니다. 앱이 이어서 올립니다.
chk.sync.pending.en=Waiting to sync. The app sends the changes by itself.
chk.sync.offline.ko=오프라인입니다. 연결되면 자동으로 이어집니다.
chk.sync.offline.en=Offline. Syncing continues by itself when the connection is back.
chk.sync.auth.ko=올리기를 멈췄습니다(GitHub 로그인이나 저장소 확인을 통과하지 못했습니다). 이유는 앱의 설정 › GitHub 백업에 있습니다.
chk.sync.auth.en=Uploading has stopped (the GitHub login or the check of the repository failed). The reason is in Settings › GitHub backup in the app.
chk.sync.other.ko=동기화 문제: %s
chk.sync.other.en=Sync problem: %s
chk.sync.unknown.ko=앱이 꺼져 있어 확인하지 못했습니다.
chk.sync.unknown.en=Could not check because the app is not running.
'@
$Messages = @{}
foreach ($line in ($MessageTable -split "`r?`n")) {
  $at = $line.IndexOf('=')
  $Messages[$line.Substring(0, $at)] = $line.Substring($at + 1)
}

# T KEY args...: the text in the chosen language, each %s replaced by the next argument
function T([string]$Key) {
  $text = $Messages["$Key.$Lang"]
  $from = 0
  foreach ($value in $args) {
    $at = $text.IndexOf('%s', $from)
    $text = $text.Substring(0, $at) + $value + $text.Substring($at + 2)
    $from = $at + ([string]$value).Length
  }
  $text
}
function Write-Step([int]$Number, [string]$Name, [string]$Result, [string]$Detail = '') {
  if ($Detail) { $Detail = " ($Detail)" }
  Write-Host "[$Number/$Steps] $(T "step.$Name") … $(T "res.$Result")$Detail"
}
function Stop-Step([int]$Number, [string]$Name, [string]$Why, [string]$Todo) {
  Write-Step $Number $Name 'failed'
  Write-Host "  $(T 'lbl.why') $Why"
  Write-Host "  $(T 'lbl.todo') $Todo"
  Write-Host (T 'win.rerun')
  exit 1
}

# ---- what is on this computer, read only ----
# '' when the program does not run. Continue: with Stop, PowerShell 5.1 ends the script at the first line a program writes to stderr.
function Get-ToolVersion([string]$Exe) {
  $ErrorActionPreference = 'Continue'
  try { $said = [string]@(& $Exe --version 2>$null)[0] } catch { return '' }
  if ($said -match '\d+(\.\d+)+') { $Matches[0] } else { '' }
}
function Test-Version([string]$Found, [string]$Needed) { $Found -and ([version]$Found -ge [version]$Needed) }
function Get-OnPath([string]$Name) { (Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
# The git that keyref itself will use: the one on PATH, else the one in the folder src/git-tools.ts looks in ($GitExe).
function Find-Git {
  $found = Get-OnPath 'git.exe'
  if ($found) { $found } elseif (Test-Path -LiteralPath $GitExe) { $GitExe }
}
function Find-Bun {
  foreach ($exe in @((Get-OnPath 'bun.exe'), (Join-Path $env:USERPROFILE '.bun\bin\bun.exe'), $BunExe)) {
    if ($exe -and (Test-Path -LiteralPath $exe) -and (Test-Version (Get-ToolVersion $exe) $BunVersion)) { return $exe }
  }
}
function Read-Json([string]$Path) {
  try { Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $null }
}
function Test-DaemonRunning {
  $lock = Read-Json (Join-Path $DataDir 'daemon.lock')
  if (-not $lock -or -not $lock.pid) { return $false }
  (Get-Process -Id $lock.pid -ErrorAction SilentlyContinue).ProcessName -eq 'keyref'
}
# The user PATH as it is written, with names such as %USERPROFILE% left as names.
function Get-UserPath($Key) { [string]$Key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') }
function Test-UserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $key) { return $false }
  try { ((Get-UserPath $key) -split ';') -contains $AppDir } finally { $key.Close() }
}

# ---- step 1: Windows ----
function Test-Administrator {
  if ($env:OS -ne 'Windows_NT') { return $false } # Step-Windows says what is wrong
  $me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Step-Windows {
  $version = [Environment]::OSVersion.Version
  $arm = 'ARM64' -in @($env:PROCESSOR_ARCHITECTURE, $env:PROCESSOR_ARCHITEW6432)
  $needed = if ($arm) { $MinWindowsArmBuild } else { $MinWindowsBuild }
  if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem -or $version.Build -lt $needed) {
    Stop-Step 1 'win' (T 'win.old.why' "$version") (T 'win.old.todo')
  }
  $package = Read-Json (Join-Path $PSScriptRoot 'package.json')
  if (-not $package -or $package.name -ne 'keyref') { Stop-Step 1 'win' (T 'win.folder.why' $PSScriptRoot) (T 'win.folder.todo') }
  $free = [int64][Math]::Floor((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($env:LOCALAPPDATA))).AvailableFreeSpace / 1MB)
  if ($free -lt $MinDiskMb) { Stop-Step 1 'win' (T 'win.disk.why' $free) (T 'win.disk.todo') }
  Write-Step 1 'win' 'done' "$version"
  $policy = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue
  if ($policy.VerifiedAndReputablePolicyState -eq 1) { Write-Host (T 'win.sac') }
}

# ---- the plan: what changes on this computer, shown once, asked once ----
function Confirm-Plan {
  Write-Host (T 'plan.head')
  if (-not (Find-Git)) { Write-Host (T 'win.plan.git' $GitVersion $GitDir) }
  if (-not (Find-Bun)) { Write-Host (T 'win.plan.bun' $BunVersion $ToolDir) }
  Write-Host (T 'win.plan.app' $AppDir)
  if ($Yes) { return }
  Write-Host "$(T 'plan.ask') " -NoNewline
  $answer = [Console]::ReadLine()
  if ($null -eq $answer) {
    Write-Host ''
    Write-Host (T 'win.plan.needyes')
    exit 1
  }
  if ($answer.Trim() -notin @('y', 'yes', '예', '네')) {
    Write-Host (T 'plan.declined')
    exit 1
  }
}

# ---- steps 2 and 3: git and Bun ----
# Downloads a ZIP, checks it, and moves $Entry of it ('' for all of it) to $Dest. The work folder is on the drive of $Dest, so a
# cut-off run leaves nothing half copied there.
function Install-Zip([int]$Number, [string]$Step, [string]$Name, [string]$Url, [string]$Sha256, [string]$Entry, [string]$Dest) {
  $work = Join-Path $ToolDir ('tmp-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  try {
    $zip = Join-Path $work 'download.zip'
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $zip -TimeoutSec 60
    } catch {
      Stop-Step $Number $Step (T 'tools.download.why' $Name) (T 'tools.download.todo')
    }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $Sha256) {
      Stop-Step $Number $Step (T 'tools.hash.why' $Name) (T 'tools.hash.todo')
    }
    try {
      $out = Join-Path $work 'out'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($zip, $out)
      $from = if ($Entry) { Join-Path $out $Entry } else { $out }
      New-Item -ItemType Directory -Force -Path (Split-Path $Dest) | Out-Null
      # an antivirus program can hold new files for a few seconds
      for ($try = 1; ; $try++) {
        try { Move-Item -LiteralPath $from -Destination $Dest -Force; break } catch { if ($try -ge 10) { throw }; Start-Sleep -Seconds 1 }
      }
    } catch {
      Stop-Step $Number $Step (T 'win.place.why' $Name $Dest) (T 'win.place.todo')
    }
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}
function Step-Git {
  $exe = Find-Git
  $result = 'already'
  if (-not $exe) {
    if (Test-Path -LiteralPath $GitDir) { Stop-Step 2 'git' (T 'tools.exists.why' $GitDir) (T 'tools.exists.todo') }
    Write-Step 2 'git' 'working'
    Write-Host (T 'tools.fetching' 'git' $GitVersion)
    Install-Zip 2 'git' 'git' $GitUrl $GitSha256 '' $GitDir
    $exe = $GitExe
    $result = 'done'
    if (-not (Get-ToolVersion $exe)) { Stop-Step 2 'git' (T 'win.broken.why' 'git' $exe) (T 'win.broken.todo') }
  }
  $version = Get-ToolVersion $exe
  if (-not (Test-Version $version $MinGitVersion)) { Stop-Step 2 'git' (T 'win.gitold.why' $version $exe) (T 'win.gitold.todo') }
  Write-Step 2 'git' $result $version
}
function Step-Bun {
  $exe = Find-Bun
  $result = 'already'
  if (-not $exe) {
    Write-Step 3 'bun' 'working'
    Write-Host (T 'tools.fetching' 'Bun' $BunVersion)
    Install-Zip 3 'bun' 'Bun' $BunUrl $BunSha256 'bun-windows-x64-baseline\bun.exe' $BunExe
    $exe = Find-Bun
    $result = 'done'
    if (-not $exe) { Stop-Step 3 'bun' (T 'win.broken.why' 'Bun' $BunExe) (T 'win.broken.todo') }
  }
  Write-Step 3 'bun' $result (Get-ToolVersion $exe)
  $script:Bun = $exe
}

# ---- step 4: the app ----
# Before `install-app`, which adds the folder only when it is missing: that way writes the whole PATH back with every %NAME% replaced.
function Add-UserPath {
  if (Test-UserPath) { return }
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    $key.SetValue('Path', ((Get-UserPath $key).TrimEnd(';') + ';' + $AppDir).TrimStart(';'), 'ExpandString')
  } finally {
    $key.Close()
  }
  [Environment]::SetEnvironmentVariable('KEYREF_INSTALL', '', 'User') # removes a name that is not there: this tells Windows to read PATH again
}
function Step-App {
  Write-Step 4 'app' 'working'
  $path = $env:Path
  $env:Path = "$(Split-Path $Bun);$path" # install-app starts `bun` by name
  Push-Location -LiteralPath $PSScriptRoot
  try {
    & $Bun install --frozen-lockfile --ignore-scripts | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Step 4 'app' (T 'app.bun.why') (T 'win.appbun.todo') }
    Add-UserPath
    & $Bun run install-app | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Step 4 'app' (T 'app.build.why') (T 'app.build.todo') }
  } finally {
    Pop-Location
    $env:Path = $path
  }
  Write-Step 4 'app' 'done' $Exe
}

# ---- step 5 and -Check ----
$GuideOf = @{ login = 7; repo = 7; setup = 3; app = 10; sync = 10 } # row -> section of INSTALL.html, 2 for the others (as install.sh)
function Write-Row([string]$Name, [string]$Level, [string]$Detail, [string]$Fix = '') {
  Write-Host "  [$(T "lvl.$Level")] $(T "row.$Name"): $Detail"
  if ($Level -eq 'ok') { return }
  if ($Level -eq 'problem') { $script:Problems++ } else { $script:Warnings++ }
  if ($Fix) { Write-Host "      $(T 'lbl.fix') $Fix" }
  $section = if ($GuideOf.ContainsKey($Name)) { $GuideOf[$Name] } else { 2 }
  Write-Host "      $(T 'lbl.guide' $section)"
}
# The lines of `keyref status` as a table; $null when it fails. It starts the app when the app is off.
function Get-Status {
  $ErrorActionPreference = 'Continue'
  try { $lines = @(& $Exe status 2>$null) } catch { return $null }
  if ($LASTEXITCODE -ne 0) { return $null }
  $status = @{ version = [string]$lines[0] }
  foreach ($line in $lines) { if ($line -match '^(state|sync|web): (.*)$') { $status[$Matches[1]] = $Matches[2] } }
  $status
}
function Test-SignedIn {
  $ErrorActionPreference = 'Continue'
  try { & gh.exe auth status 2>$null | Out-Null; $LASTEXITCODE -eq 0 } catch { $false }
}
function Write-SyncRow([string]$Sync, [bool]$SignedIn) {
  $problem = if ($Sync -match '\((.+)\)$') { $Matches[1] } else { '' }
  switch ($problem) {
    '' {
      switch ($Sync) {
        'synced' { Write-Row 'sync' 'ok' (T 'chk.sync.synced') }
        'pending' { Write-Row 'sync' 'ok' (T 'chk.sync.pending') }
        'only on this computer' { Write-Row 'sync' 'ok' (T 'chk.sync.local') }
        default { Write-Row 'sync' 'ok' $Sync }
      }
    }
    'offline' { Write-Row 'sync' 'warn' (T 'chk.sync.offline') (T 'fix.app.off') }
    # signed out is a choice, so it is no problem; signed in, the app refused the repository
    'auth' { Write-Row 'sync' $(if ($SignedIn) { 'problem' } else { 'warn' }) (T 'chk.sync.auth') (T 'fix.login.out') }
    default { Write-Row 'sync' 'problem' (T 'chk.sync.other' $problem) (T 'fix.app.off') }
  }
}
function Write-AppRows($Status, [bool]$Running, [bool]$SignedIn) {
  if (-not $Status) {
    $fix = if (Test-Path -LiteralPath $Exe) { T 'fix.app.off' } else { '' } # not installed: the first row has the fix
    if ($Running) { Write-Row 'app' 'problem' (T 'chk.app.noanswer') $fix } else { Write-Row 'app' 'warn' (T 'chk.app.off') $fix }
    Write-Row 'setup' 'warn' (T 'chk.setup.unknown') $fix
    Write-Row 'sync' 'warn' (T 'chk.sync.unknown') $fix
    return
  }
  if ($Status.web -like 'http*') { Write-Row 'app' 'ok' (T 'chk.app.ok' $Status.web) } else { Write-Row 'app' 'problem' (T 'chk.app.noweb') (T 'win.fix.port' $WebPort) }
  if ($Status.state -eq 'setup-required') {
    Write-Row 'setup' 'warn' (T 'chk.setup.need') (T 'fix.setup.need')
    Write-Row 'sync' 'ok' (T 'chk.sync.before')
    return
  }
  Write-Row 'setup' 'ok' $(if ($Status.state -eq 'locked') { T 'chk.setup.locked' } else { T 'chk.setup.unlocked' })
  Write-SyncRow $Status.sync $SignedIn
}
# Prints the rows and returns the status of the app. -Start: the install starts the app; -Check only asks one that runs.
function Invoke-Check([switch]$Start) {
  $script:Problems = 0
  $script:Warnings = 0
  $installed = Test-Path -LiteralPath $Exe
  $running = $installed -and ($Start -or (Test-DaemonRunning))
  $status = if ($running) { Get-Status } else { $null }
  if (-not $installed) { Write-Row 'version' 'problem' (T 'chk.version.missing') (T 'win.fix.rerun') }
  else { Write-Row 'version' 'ok' $(if ($status) { "$($status.version), $Exe" } else { $Exe }) }
  $git = Find-Git
  $gitVersion = if ($git) { Get-ToolVersion $git } else { '' }
  if (Test-Version $gitVersion $MinGitVersion) { Write-Row 'git' 'ok' "$gitVersion, $git" } else { Write-Row 'git' 'problem' (T 'win.git.missing') (T 'win.fix.rerun') }
  # The repository of the data is the one the app keeps. The app checks it before every upload; a refusal shows in the sync row.
  $repo = (Read-Json (Join-Path $DataDir 'remote.json')).repo
  $signedIn = Test-SignedIn
  if ($signedIn) { Write-Row 'login' 'ok' (T 'win.login.ok') }
  elseif (-not $repo) { Write-Row 'login' 'ok' (T 'chk.login.none') }
  elseif (-not (Get-OnPath 'gh.exe')) { Write-Row 'login' 'warn' (T 'chk.login.nogh') (T 'win.fix.gh') }
  else { Write-Row 'login' 'warn' (T 'win.login.out') (T 'fix.login.out') }
  Write-Row 'repo' 'ok' $(if ($repo) { $repo } else { T 'chk.repo.none' })
  if (Test-UserPath) { Write-Row 'path' 'ok' $AppDir } else { Write-Row 'path' 'problem' (T 'win.path.missing' $AppDir) (T 'win.fix.rerun') }
  $autostart = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue).keyref
  if ($autostart -eq "`"$Exe`" status") { Write-Row 'autostart' 'ok' (T 'win.autostart.on') } else { Write-Row 'autostart' 'problem' (T 'win.autostart.missing') (T 'win.fix.rerun') }
  Write-AppRows $status $running $signedIn
  $status
}
function Step-Check {
  Write-Step 5 'check' 'working'
  $status = Invoke-Check -Start
  if ($Problems -gt 0) { Stop-Step 5 'check' (T 'check.problems.why' $Problems) (T 'win.problems.todo') }
  if ($status.state -eq 'setup-required') {
    Write-Host (T 'check.setup')
    & $Exe setup | Out-Host
  } else {
    Write-Host (T 'check.setupdone')
  }
  Write-Host (T 'win.newwindow')
  Write-Step 5 'check' 'done' (T 'check.detail' $Warnings)
}

# ---- main ----
if (-not $Lang) { $Lang = if ((Get-UICulture).Name -like 'ko*') { 'ko' } else { 'en' } }
$DataDir = if ($env:KEYREF_HOME) { $env:KEYREF_HOME } else { Join-Path $env:LOCALAPPDATA 'keyref' } # as src/platform.ts
$AppDir = Join-Path $DataDir 'app'
$Exe = Join-Path $AppDir 'keyref.exe'
$ToolDir = Join-Path $env:LOCALAPPDATA 'keyref-install'
$BunExe = Join-Path $ToolDir 'bun.exe'
$GitDir = Join-Path $env:LOCALAPPDATA 'Programs\Git' # where src/git-tools.ts looks after PATH, so PATH is not changed for it
$GitExe = Join-Path $GitDir 'cmd\git.exe'
$Bun = ''
$Problems = 0
$Warnings = 0
$oldEncoding = [Console]::OutputEncoding
try {
  [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false # Bun and keyref write UTF-8
  if (-not $AllowAdmin -and (Test-Administrator)) { Stop-Step 1 'win' (T 'win.admin.why') (T 'win.admin.todo') } # before any program of PATH runs
  if ($Check) {
    Write-Host (T 'title.check')
    Invoke-Check | Out-Null
    Write-Host (T 'check.summary' $Problems $Warnings)
    exit [int]($Problems -gt 0)
  }
  Write-Host (T 'title.install')
  Step-Windows
  Confirm-Plan
  Step-Git
  Step-Bun
  Step-App
  Step-Check
  exit 0
} finally {
  [Console]::OutputEncoding = $oldEncoding
}
