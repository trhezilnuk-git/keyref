# keyref

AI에게 API 키와 비밀번호를 보여 주지 않고 쓰게 하는 도구입니다. 값은 이 컴퓨터에서 암호화해 저장합니다. AI와 git에는 값 대신 **대체키**(`keyref://openai/main?mcp=keyref`)만 남습니다.

**English:** keyref lets AI coding tools use your API keys and passwords without showing them the values. The values stay encrypted on your computer. The AI and git see only a stand-in key. The install below is for a Mac; Windows is not tested yet. Read the [English guide](INSTALL.html?lang=en) in a browser after you download the files.

## Mac에 설치

https://github.com/trhezilnuk-git/keyref 에서 **Code › Download ZIP**으로 받아 압축을 풀고, 터미널에 두 줄을 붙여 넣습니다. GitHub 계정은 없어도 됩니다.

```
cd ~/Downloads/keyref-main
bash install.sh
```

끝나면 브라우저에 첫 설정 화면이 열립니다. Windows는 아직 시험하지 않았습니다.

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

아직 시험하지 않았습니다. 아래는 코드를 읽고 쓴 방법입니다.

1. Bun, `git`, `gh`를 설치합니다. `install.sh`는 Mac용이라 쓰지 않습니다.
2. 위의 "스크립트 없이 설치"를 합니다.
3. 실행 파일은 `%LOCALAPPDATA%\keyref\app\keyref.exe`이고 사용자 PATH에 더해집니다. **새 터미널**을 열어 `keyref setup`부터 이어 갑니다.
4. 자동 시작은 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`의 `keyref` 값입니다. 끄려면 `reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v keyref /f`를 실행합니다.
5. 데이터 폴더는 `%LOCALAPPDATA%\keyref`입니다.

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
