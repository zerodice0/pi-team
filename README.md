# pi-team

`pi-team`은 [pi](https://pi.dev) 1.6+ 확장으로, 필요할 때만 구성원 **팀**을 띄워 작업을 맡깁니다. `/team start`로 만든 팀은 git worktree 하나와 branch `pi-team/<team>`을 따로 받고, 그 worktree에서 사용자가 직접 대화하는 **팀장**(실제 orchestrator 모델로 도는 대화형 pi 세션)이 작은 일은 직접 하고 나머지는 `member_run`으로 역할별 팀원(task, scout, planner, reviewer, vision, art-reviewer, image, modeler, animator, video-editor 등)에게 맡깁니다. 일반 구성원은 각자 별도의 `pi --mode json` 프로세스로 실행되며, 별도 서버나 확장이 필요하지 않습니다. 선택 역할인 `agy`는 브리지의 헤드리스 호스트에서 실행됩니다. 두 경우 모두 상태와 결과는 팀 폴더의 실행 기록(`runs/<run id>/`)에 남습니다. `/team main`을 켜면 메인 세션이 현재 위치에서 자기 팀의 팀장이 되며, 팀장과 구성원의 상태와 실행 통계는 worktree 팀과 같은 방식으로 기록합니다. `/team main`을 실행하지 않으면 메인 세션의 모델과 도구는 바뀌지 않습니다. 메인 모드에서 `member_run`에 `worktree`로 새 브랜치 이름을 지정하면 구성원이 별도 Git worktree에서 작업합니다.

## 요구 사항과 설치

- pi 1.6 이상이 필요합니다. worktree 팀은 Git 저장소에서 만듭니다.
- [Herdr](https://herdr.dev)는 선택 사항입니다. Herdr 안에서 실행하면 팀마다 workspace를 만들고 팀장을 띄우며, Herdr 밖에서는 worktree만 만들고 팀장 실행 명령을 안내합니다.
- 일부 역할은 외부 프로그램(Baku, Blender, OpenToonz, REA 등)이 필요합니다. 자세한 내용은 [역할과 스킬](docs/roles-and-skills.md)에 있습니다.
- 읽기 전용 검토 도구와 `/team ops`는 이 저장소의 Rust 프로그램(`tools/`)을 씁니다. [Rust 툴체인](https://rustup.rs)(`cargo`)이 있으면 처음 필요할 때 `cargo build --release`로 자동 빌드하고, 없거나 빌드가 실패하면 그 도구만 꺼진 채로 나머지 기능은 그대로 동작합니다. [검토 도구와 운영 명령](docs/roles-and-skills.md#읽기-전용-검토-도구와-운영-명령)

```sh
pi install git:github.com/zerodice0/pi-team
# 선택: image 역할(Codex OAuth)
npm i --prefix ~/.pi/agent/teams/vendor pi-codex-image-gen@0.3.2
```

`pi update --extensions`로 다른 확장과 함께 갱신하며, 갱신한 뒤 실행 중인 세션은 `/reload`해야 새 코드를 씁니다. 갱신 방법과 캐시 보존 설정은 [설치와 설정](docs/configuration.md)에 있습니다.

## 빠르게 시작하기

**1. preset 고르기:** pi에서 `/login`으로 로그인한 계정에 맞춰 고릅니다. Claude만 쓰면 `claude`, Codex만 쓰면 `codex`, 둘 다 쓰면 `mix`입니다. Gemini 모델이 필요하면 [역할](#역할)의 `gemini`·`mix-gemini`를 보세요. 첫 후보에 로그인되어 있지 않으면 팀을 시작할 때 경고합니다. 후보별 로그인 상태는 `/team preset show --text`로, 모델 배치는 [설치와 설정](docs/configuration.md#preset-구조)에서 확인합니다.

**2. 모드 고르기:** 대화하면서 작은 작업을 바로 맡기려면 메인 모드, 분리된 worktree에서 팀장이 목표를 끝까지 이끌게 하려면 worktree 팀입니다. 처음이라면 메인 모드가 간단합니다.

**메인 모드:** 메인 세션이 preset의 orchestrator 모델로 바뀌고, `member_run`으로 역할별 구성원에게 바로 위임합니다.

```text
/team main mix --default      # 메인 모드를 켜고 이 호스트의 기본 preset으로 저장합니다(mix 대신 고른 preset을 적습니다)
/team panel                   # 오른쪽 팀 패널을 켜거나 끕니다(ctrl+shift+t, alt+t)
```

이후에는 평소처럼 대화하면서 「scout에게 이 오류의 원인을 찾게 해 줘」처럼 요청합니다.

**worktree 팀:** 별도 worktree에서 팀장이 목표를 맡아 진행합니다.

```text
/team start mix --title 로그인 화면 정리 -- 로그인 화면의 오류 메시지를 정리합니다
/team board                   # 팀 상태판을 엽니다
/team close <team>            # 일이 끝나면 메인 세션에서 팀을 닫습니다
```

preset을 생략하면 `/team main <preset> --default`로 저장한 기본 preset을 씁니다.

두 모드 모두 여러 명령이 필요한 작업은 구성원에게 맡기고 결과만 받습니다. 여러 위임 단계가 이어지면 중간 결과는 다음 단계에 쓰고, 사용자에게는 마지막에 모아 보고합니다. 예외와 구성원 보고 방식은 [역할과 스킬](docs/roles-and-skills.md#위임과-보고)을 참고하세요.

## 주요 명령

| 명령 | 설명 |
|---|---|
| `/team start [preset] [--title 제목] -- <목표>` | 팀을 만들고 팀장을 띄웁니다. |
| `/team delegate <alias> -- <작업>` | 별칭에 해당하는 팀에 작업을 보내고, 없으면 새로 만듭니다. |
| `/team main [<preset>\|off] [--default]` | 메인 모드를 켜거나 끕니다. |
| `/team board` · `/team panel` | 상태판 overlay와 오른쪽 팀 패널을 엽니다. |
| `/team send <주소> <내용>` | 다른 팀의 팀장(`lead@<team>`)에게 메시지를 보냅니다. 메인 모드나 팀장 세션에서는 자기 팀 구성원에게도 보냅니다. |
| `/team routes` · `/team model` · `/team effort` | 역할별 모델과 effort를 확인하고 임시로 바꿉니다. |
| `/team stats` · `/team retro` | 역할별 실행 기록과 회고를 봅니다. |
| `/team ops stats\|hosts\|test` | 실행 기록 집계(역할별 중단 비율, 소요 시간, 비용, 품질 기록), SSH 호스트별 pi와 pi-team 설치 버전 비교, 격리된 테스트 실행을 모델 비용 없이 실행합니다. 팀장과 메인 세션에는 같은 기능의 `team_ops` 도구도 있습니다. |
| `/team resume <team>` · `/team close <team>` | 꺼진 팀장을 다시 띄우거나 팀을 닫습니다. |
| `/team close --gone` | 현재 저장소에서 worktree가 사라진 팀을 한 번의 확인으로 닫습니다. |
| `/team decision <show\|cancel\|republish\|setup>` | 결정 페이지를 확인·취소·재게시하거나 접근 방식을 설정합니다. |
| `/team setup` | 이 호스트의 설정(기본 preset, 캐시 보존, 회고 호스트, 장기 실행 알림, 결정 페이지 접근)을 한 메뉴에서 바꿉니다. 메인 세션에서 실행합니다. 임베딩 검색은 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)의 `/embedding setup`에서 설정합니다. |
| `/handoff [목표]` | TUI에서 인계 초안을 작성하고 편집한 뒤 새 세션을 엽니다. |
| `/auto-handoff on\|off\|<퍼센트>\|status` | 자동 인계와 1시간 캐시 워밍을 켜거나 끄고, 임계값이나 상태를 확인합니다. [동작과 제한](docs/configuration.md#세션-인계와-유휴-캐시-워밍) |

팀 명령과 옵션은 [사용 안내의 명령](docs/usage.md#명령)에 있습니다.

## 역할

기본 preset은 `mix`, `advanced`, `mix-gemini`, `gemini`, `claude`, `claude-advanced`, `codex`입니다. 역할별로 모델 후보나 실행 방식을 지정합니다(`claude` 계열에는 `image` 역할이 없습니다).

`mix`에서는 GPT-6.3 Astra가 팀장과 3D 모델링을, Sonnet이 일반 작업을, GPT-6.2 Sol이 전문 개발과 QA를 맡습니다. 설계에는 Fable을, 코드·보안 검토와 디자인·문서 작성에는 Opus를 우선합니다.

`mix-gemini`는 Opus를 팀장으로 두고 Gemini 4 Neon이 `task`로 구현을 맡습니다. 이미지 생성·편집에는 선택 역할 `agy`를 쓸 수 있습니다. `gemini`는 Sol을 팀장으로 두고 `task`에 Gemini 4 Neon을, 개발 역할 네 개에 Gemini 4 Carbon을 씁니다. 두 Gemini preset 모두 코드·보안 검토에는 Opus를 우선합니다. Antigravity 브리지는 이 두 기본 preset에서만 씁니다.

두 preset에서 Gemini 모델을 쓰려면 Antigravity CLI와 Google AI Pro가 필요합니다. 브리지를 사용할 수 없으면 `task`를 실행할 수 없으므로 두 preset으로 새 팀을 시작하거나 메인 모드를 전환할 수 없습니다. 다만 두 preset 중 하나를 호스트 기본값으로 지정했다면, 브리지를 사용할 수 없어도 새 세션은 그 preset으로 메인 모드를 시작합니다. 첫 프롬프트에서 Antigravity CLI를 쓰는 역할을 숨기고 사용자에게 이유를 알립니다. [역할 배치와 사용 조건](docs/configuration.md#preset-구조)을 확인하세요.

| 분야 | 역할 |
|---|---|
| 조율 | `orchestrator`(팀장) |
| 구현 | `task`, `frontend-dev`, `mobile-dev`, `game-dev`, `cloud-dev` |
| 조사·계획·검토(읽기 전용) | `scout`, `planner`, `reviewer`, `vision`, `art-reviewer`, `ux-reviewer`, `security-reviewer`(`scout`, `planner`, `reviewer`, `ux-reviewer`, `security-reviewer`는 bash 없이 쓰는 읽기 전용 `repo_*` 검토 도구를 받습니다) |
| 디자인·모션 | `ui-designer`, `flutter-designer`, `motion-designer` |
| 이미지·3D·영상 | `image`, `agy`(`mix-gemini`에서만, Antigravity 내장 이미지 도구), `modeler`, `animator`, `video-editor` |
| 검증·문서·분석 | `qa-tester`, `tech-writer`, `reverse-engineer` |

역할을 고르는 기준과 역할 전용 스킬은 [역할과 스킬](docs/roles-and-skills.md)에 있습니다. `agy`는 [Antigravity CLI를 쓰는 선택 역할](docs/roles-and-skills.md#agy-antigravity-cli)입니다. 비용 기준 장기 실행 알림(`checkpoint`)은 `agy`에 적용되지 않습니다.

## 주요 설정

| 파일 | 주요 키 |
|---|---|
| `~/.pi/agent/teams/main.json` | `preset`(메인 모드와 팀 시작의 기본값), `cacheRetention`·`memberCacheRetention`, `checkpoint`(장기 실행 알림), `decisionPages`(결정 페이지 접근), `retroHosts`(회고를 모을 SSH 호스트). `/team setup`으로 바꿀 수 있습니다. |
| `~/.pi/agent/embedding.json` | [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)가 관리하는 선택 설정입니다. 확장을 설치하고 `/embedding setup`에서 서버 주소와 사용 여부를 정하면 `team_skills`가 의미 유사도로 순위를 매깁니다. 확장이 없거나 서버를 쓸 수 없으면 단어 검색으로 돌아갑니다. |
| `~/.pi/agent/teams/presets.json`, `<repo>/.pi/teams/presets.json` | 기본 [`presets.default.json`](presets.default.json) 위에 겹치는 `"version": 2` 설정입니다. `models`(모델 별칭), `presets.<이름>`의 `extends`·`slots`·`roles` |
| `~/.pi/agent/teams/aliases.json`, `<repo>/.pi/teams/aliases.json` | 팀 별칭 |
| `~/.pi/agent/teams/start-ignore`, `<repo>/.pi/teams/start-ignore` | 팀 시작 때 제외할 파일(gitignore 문법) |

새 모델이 나오면 `models`의 별칭 한 줄만 바꾸면 됩니다. 자세한 형식은 [설치와 설정](docs/configuration.md)에 있습니다.

## 자세한 문서

- [사용 안내](docs/usage.md): 주요 기능, 전체 명령, 메인 모드, 우편함, 팀 패널과 상태판, 테스트 진행 상황, Herdr 사이드바
- [설치와 설정](docs/configuration.md): 설치와 갱신, 캐시 보존, 설정 파일, preset 구조, 역할 속성
- [역할과 스킬](docs/roles-and-skills.md): 역할 전용 스킬, 역할을 고르는 기준, 3D·영상 작업 절차, 팀원 전용 MCP 서버
- [결정 페이지](docs/decision-pages.md): `team_decide`, 내장 서버, 원격 접근, 외부 게시 서비스
- [팀 운영](docs/team-operations.md): 캐시와 압축, 구성원이 받는 문맥, 디스크 관리, 착수 점검과 지시문 양식
- [실행 기록과 회고](docs/stats-and-retro.md): 실행 통계, 장기 실행 알림, 스킬 판단, `team_skills` 적중률, 역할 라우팅, 팀 회고, 개선 루프
- [설계 문서](docs/DESIGN.md)

## 개발

```sh
npm install        # 타입 검사용 devDependencies(pi 1.6.0 패키지 사본, TypeScript)
npm run typecheck
```

Rust 프로그램은 `cd tools && cargo build --release && cargo test && cargo clippy --all-targets`로 확인합니다. 결과물은 git이 무시하는 `tools/target/`에 생깁니다.

pi가 제공하는 패키지(`@earendil-works/*`, `typebox`)는 `peerDependencies`로 선언합니다. `devDependencies`의 사본은 타입 검사와 LSP에만 쓰이며, pi는 실행할 때 자기 사본을 연결합니다.

## 라이선스

MIT

## Tests

Node 테스트는 격리된 홈과 agent 디렉터리에서 실행합니다. 테스트 preload는 호스트 agent 디렉터리를 거부합니다. 모든 `*.test.ts`는 첫 줄에서 `test-isolation.ts`를 불러와, `node --test x.test.ts`처럼 직접 실행해도 HOME이나 agent 디렉터리가 임시 디렉터리 밖이면 테스트 본문과 준비 코드가 실행되기 전에 멈춥니다. 직접 돌릴 때는 `npm test -- x.test.ts`를 쓰세요. RPC 테스트는 시나리오마다 임시 홈과 agent 디렉터리, 별도 Pi 프로세스, 합성 모델을 사용합니다. API 키는 필요하지 않습니다.

`npm test`는 아래 절차 가운데 Node 테스트 부분을 한 번에 실행합니다. 임시 홈과 agent 디렉터리를 만들고 Herdr 환경 변수와 pi-team 구성원 환경 변수를 비운 채 `test-preload.ts`와 함께 `*.test.ts` 전체를 돌린 뒤 임시 디렉터리를 지웁니다. 인자를 붙이면 `node --test`에 그대로 전달합니다(예: `npm test -- team-surfaces.test.ts`). 타입 검사는 `npm run typecheck`입니다. `npm test`는 `tests/handoff-rpc.py`를 실행하지 않으므로 이 스크립트는 따로 돌립니다.

```sh
scratch=$(node -p 'require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "pi-team-test-"))')
mkdir "$scratch/home" "$scratch/agent"
env -u HERDR_PANE_ID -u HERDR_WORKSPACE_ID -u HERDR_SOCKET \
  -u PI_TEAM_MEMBER -u PI_SUBAGENT_CHILD -u PI_TEAM_RUN_DIR -u PI_TEAM_MAIN_KEY -u PI_TEAM_RUN_ID -u PI_TEAM_MAIN_SCOPE -u PI_SUBAGENT_CACHE_RETENTION -u PI_CODING_AGENT \
  HOME="$scratch/home" USERPROFILE="$scratch/home" PI_CODING_AGENT_DIR="$scratch/agent" \
  node --import ./test-preload.ts --test *.test.ts
rm -rf "$scratch"
python3 tests/handoff-rpc.py
```

세션 안에서는 `/team ops test`(또는 `team_ops` 도구의 `test`)가 같은 격리 절차를 한 번에 실행하고 통과·실패 수를 요약합니다. `--suite rpc`나 `all`을 주면 `tests/handoff-rpc.py`도 실행합니다. 비용이 드는 `tests/handoff-cache.py`는 포함하지 않습니다. 검토 도구를 실제 Pi 프로세스에 올려 확인하려면 `python3 tests/repo-tools-rpc.py`를 실행합니다. 합성 모델이 `repo_log`, `repo_search`, `team_ops`를 한 번씩 호출하며, 처음 실행할 때는 Rust 프로그램을 빌드하느라 오래 걸릴 수 있습니다. Rust 프로그램 자체의 테스트는 `cd tools && cargo test`입니다.

설치된 Pi로 확인할 때는 `python3 tests/handoff-rpc.py --cli /path/to/pi/dist/bundle/cli.js`를 실행합니다. `pi.appendUsage`를 쓰는 워밍은 Pi 1.8.0 이상에서 확인할 수 있습니다. `tests/handoff-cache.py --help`에 실제 Anthropic 요청을 2회 보내는 별도 확인 방법이 있습니다. 이 확인은 비용이 들며, 격리된 임시 에이전트 디렉터리에 필요한 Anthropic 인증 정보만 복사합니다.
