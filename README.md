# keyref

AI에게 API 키와 비밀번호를 보여 주지 않고 쓰게 하는 도구입니다. 값은 이 컴퓨터에서 암호화해 저장합니다. AI와 git에는 값 대신 **대체키**(`keyref://openai/main?mcp=keyref`)만 남습니다.

**English:** keyref lets AI coding tools use your API keys and passwords without showing them the values. The values stay encrypted on your computer. The AI and git see only a stand-in key. Install it on a Mac with `bash install.sh`, on Windows 10 or 11 with `powershell -ExecutionPolicy Bypass -File install.ps1` in the downloaded folder. Nobody has tried it by hand on a real Windows PC yet. Read the [English guide](INSTALL.html?lang=en) in a browser after you download the files.

## Mac에 설치

https://github.com/trhezilnuk-git/keyref 에서 **Code › Download ZIP**으로 받아 압축을 풀고, 터미널에 두 줄을 붙여 넣습니다. GitHub 계정은 없어도 됩니다.

```
cd ~/Downloads/keyref-main
bash install.sh
```

끝나면 브라우저에 첫 설정 화면이 열립니다. Windows는 아래 [Windows](#windows) 절을 봅니다.

> **최초 키는 잃으면 되찾을 수 없습니다.** 첫 설정 화면에 한 번만 나옵니다. 서로 다른 두 곳에 적고, 백업 파일과 다른 곳에 둡니다.

## 문서

| 읽을 사람 | 문서 |
|---|---|
| keyref를 쓰는 사람 | [INSTALL.html](INSTALL.html). 브라우저로 엽니다. 설치, 첫 설정, 백업, 복구, 문제 해결 |
| AI 코딩 도구 | [AI-GUIDE.md](AI-GUIDE.md). 도구 사용법, 오류별 할 일, 설치 돕기, `.held` 복구, 한계 |
| 진짜 키 없이 먼저 해 볼 사람 | [examples/hello-keyref](examples/hello-keyref/README.md). 가짜 날씨 서비스로 처음부터 끝까지 따라 합니다 |
| 개발자 | 이 문서의 아래쪽 |

이 저장소에는 코드만 있습니다. 키나 백업 파일을 올리지 않습니다. 라이선스는 [MIT](LICENSE)입니다.

## 스크립트 없이 설치

`install.sh`가 하는 일을 직접 하는 방법입니다. `git`, `gh`, [Bun](https://bun.sh)이 필요합니다.

```
git clone https://github.com/trhezilnuk-git/keyref ~/keyref
cd ~/keyref
bun install --frozen-lockfile --ignore-scripts
bun run install-app
keyref setup
```

Mac에서 `keyref` 명령은 `~/.local/bin/keyref`에 연결됩니다. "is not on your PATH"가 나오면 `~/.zshrc`에 `export PATH="$HOME/.local/bin:$PATH"`를 더하고 새 터미널을 엽니다.

새 버전으로 올릴 때는 이 폴더에서 `git pull --ff-only` 뒤 `bash install.sh`를 실행합니다. 고친 파일은 덮어쓰지 않습니다.

## Windows

Windows 10(1809 이상)과 11의 64비트에서 씁니다. GitHub Actions의 Windows에서 설치, 첫 설정, 새 버전으로 바꾸기, 점검을 자동으로 돌려 봅니다. **사람이 실제 PC에서 해 본 적은 아직 없습니다.**

### 설치

1. ZIP을 받아 오른쪽 단추로 누르고 **압축 풀기**를 고릅니다. `install.ps1`이 보이는 폴더를 엽니다. `keyref-main` 폴더 안에 `keyref-main` 폴더가 하나 더 있을 수 있습니다.
2. 탐색기 위쪽의 주소 칸에 `powershell`을 입력하고 Enter를 누릅니다. 관리자로 열지 않습니다. 관리자 창에서는 설치가 멈춥니다. 관리자 창만 열리는 계정이면 아래 줄 끝에 `-AllowAdmin`을 붙입니다.
3. 아래 한 줄을 붙여 넣고, 질문에 `y`로 답합니다.

```
powershell -ExecutionPolicy Bypass -File install.ps1
```

끝나면 브라우저에 첫 설정 화면이 열립니다. `keyref` 명령은 새 PowerShell 창에서 쓸 수 있습니다. GitHub 계정과 `gh`는 없어도 됩니다.

`install.ps1`이 하는 일:

- **Bun 1.3.12 이상**이 없으면 공식 배포에서 받아 SHA-256을 확인하고 `%LOCALAPPDATA%\keyref-install`에 둡니다.
- **git**이 없으면 Git for Windows의 작은 판(MinGit)을 같은 방법으로 받아 `%LOCALAPPDATA%\Programs\Git`에 둡니다. git이 없어도 앱과 첫 화면은 열리지만, 금고를 만들 수 없어 첫 설정이 끝나지 않습니다. 이미 있는 git은 2.28 이상이어야 합니다.
- 앱을 만들어 `%LOCALAPPDATA%\keyref\app\keyref.exe`에 두고, 그 폴더를 사용자 PATH에 더하고, 로그인할 때 자동으로 시작하게 합니다.

### Windows가 막을 때

| 막는 것 | 언제 | 할 일 |
|---|---|---|
| 실행 정책("이 시스템에서 스크립트를 실행할 수 없으므로", "디지털 서명되지 않았습니다") | `-ExecutionPolicy Bypass`를 빼고 실행했을 때. ZIP에서 푼 파일에는 "인터넷에서 받은 파일" 표시가 있습니다 | 위의 한 줄을 그대로 씁니다. 이번 실행에만 적용되고 Windows 설정은 바뀌지 않습니다 |
| 회사가 정한 실행 정책 | 위의 한 줄로도 같은 말이 나올 때. 회사의 정책은 이 옵션보다 앞섭니다 | 회사의 관리자에게 물어봅니다 |
| SmartScreen("Windows의 PC 보호") | 인터넷에서 받은 프로그램을 탐색기에서 두 번 눌러 열 때. 이 설치는 PowerShell에서 하고 `keyref.exe`는 이 컴퓨터에서 만들므로 나오지 않을 것으로 봅니다(실제 PC에서 확인하지 않음) | 나오면 멈추고, 어떤 파일인지 확인합니다 |
| [스마트 앱 컨트롤](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003)(Windows 11) | 켜져 있으면 `install.ps1`이 처음에 알려 줍니다. `keyref.exe`에는 서명이 없어 막힐 수 있습니다 | 앱 하나만 허용하는 방법은 없습니다. 끄면 컴퓨터 전체의 보호가 줄어드니, 끄지 않으려면 이 컴퓨터에서는 keyref를 쓰지 않습니다 |

### 점검, 새 버전, 삭제

- **점검**: 같은 폴더에서 `powershell -ExecutionPolicy Bypass -File install.ps1 -Check`. 바뀌는 것은 없습니다.
- **새 버전**: 앱에서 백업한 뒤 새 ZIP을 풀고, 그 폴더에서 설치와 같은 줄을 실행합니다. 데이터는 그대로입니다. 켜져 있던 keyref가 다시 시작하므로 비밀번호를 다시 입력합니다.
- **삭제**: 쓸 키가 있으면 백업과 최초 키부터 확인합니다. 아래 두 줄을 실행하고, 탐색기 주소 칸에 `%LOCALAPPDATA%`를 넣어 `keyref`(데이터와 앱)와 `keyref-install` 폴더를 지웁니다. `Programs\Git`은 `install.ps1`이 받았고 다른 데서 쓰지 않을 때만 지웁니다. 사용자 환경 변수 `Path`에서 `keyref\app` 줄도 지웁니다.

```
Stop-Process -Name keyref
reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v keyref /f
```

자동 시작만 끄려면 둘째 줄만 실행합니다.

### 안내서의 Mac 명령을 Windows에서 할 때

안내서와 앱의 설명은 단추로 Mac과 Windows를 고릅니다. 처음에는 이 컴퓨터의 것이 나옵니다.

| 안내서(Mac) | Windows |
|---|---|
| 터미널 | PowerShell |
| `bash install.sh`, `bash install.sh --check` | `powershell -ExecutionPolicy Bypass -File install.ps1`, 끝에 `-Check` |
| `~/Library/Application Support/keyref`(데이터 폴더) | `%LOCALAPPDATA%\keyref` |
| 활성 상태 보기에서 `keyref` 끄기 | `Stop-Process -Name keyref` |
| 비밀번호를 잊었을 때의 `mv` 명령 | `Rename-Item "$env:LOCALAPPDATA\keyref" keyref.old` |
| `gh`가 없을 때 `bash install.sh` | https://cli.github.com 에서 `gh`를 받아 설치하고 컴퓨터를 다시 켜기 |

### ssh 원격

ssh 원격을 쓸 때: keyref는 git을 백그라운드로 돌려서 ssh가 키 암호를 물을 수 없습니다. 먼저 `ssh-add`로 키를 ssh-agent에 올립니다. 그러지 않으면 동기화마다 60초를 기다린 뒤 실패합니다. 바로 실패하게 하려면 `~/.ssh/config`의 해당 호스트에 `BatchMode yes`를 더합니다.

## 개발자용

```
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
bun run check:guide
bun run check:mac
```

- `bun run check:mac`: 타입 검사, 테스트, 위험 확인용 실행 파일 빌드와 실행을 Mac에서 한 번에 합니다.
- `bun run check:guide`: `INSTALL.html`을 화면 없는 Chrome으로 열어, 모든 카드가 두 언어와 두 화면 폭(1440, 390)에서 제대로 열리는지 봅니다.
- GitHub Actions CI는 **Windows만** 돕니다. Mac 변경은 `check:mac`을 직접 돌려 확인합니다.
- 시험은 임시 폴더와 환경 변수 `KEYREF_HOME`을 씁니다. 실제 데이터 폴더를 건드리지 않습니다.
- `INSTALL.html`은 앱의 `/guide`로도 열립니다. 앱 화면이 여는 절 id는 `ui/guide-links.js`에 있습니다. 절 id를 바꾸면 옛 id도 자리로 남깁니다.
