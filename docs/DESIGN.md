# pi-team 설계 v3 (확정)

- 확정일: 2026-11-25. 사용자 결정 D1~D8과 E1~E4, 추가 요청(overlay TUI)을 반영했습니다. v2 원문은 `DESIGN-v2.md`에 있습니다.
- 대상: pi 1.6.0. 검증 환경에서는 anthropic과 openai-codex OAuth로 로그인되어 있습니다. 확정할 때는 pi-subagents 0.90.x로 구성원을 실행했지만, 지금은 pi-team 자체 런타임(`runtime/`)이 구성원을 실행하고 pi-subagents를 쓰지 않습니다. 구성원 실행 구조는 `DESIGN-member-runtime.md`에 있습니다.

## 1. 확정 결정

| # | 결정 |
|---|---|
| D1 | 시작은 `/team` 명령으로 합니다. **사용자가 대화에서 명시적으로 요청한 경우** 메인 모델도 팀 도구로 시작할 수 있습니다. |
| D2/E1 | 팀장은 **독립된 대화형 pi 세션**입니다. Herdr 안이면 팀마다 `herdr worktree create`로 worktree workspace를 만들고 그 pane에서 실행합니다. 사용자는 팀장과 직접 대화합니다. |
| D3 | 팀 worktree는 HEAD(또는 `--base`)에서 branch `pi-team/<team>`으로 만듭니다. 끝나도 보존하고, 병합은 사용자가 결정합니다. `/team close`로 정리합니다. |
| D4 | 기본 preset `mix`는 v2 §4 표대로 둡니다(아래 §4). |
| D5 | 팀 사이 메시지는 **팀장끼리만** 주고받습니다. 팀원은 자기 팀 안에서만 보냅니다. |
| D6 | 메인의 pi-subagents(`subagents_enable`)는 그대로 둡니다. 이후 바뀌었습니다: 구성원 실행을 pi-team 자체 런타임으로 옮기면서 pi-team은 pi-subagents의 도구, 이벤트, 설정을 쓰지 않습니다. 사용자가 따로 설치한 pi-subagents는 원래 설정대로 동작합니다(`DESIGN-member-runtime.md` 5.14, D4). |
| D7 | image 역할에만 `pi-codex-image-gen@0.3.2`를 로드합니다. 메인에는 설치하지 않습니다. 검증에 실패하면 image 역할을 비활성화합니다. |
| D8 | 코드는 로컬 Git 저장소에 둡니다. 로컬에서 `pi install <path>`로 연결합니다. |
| E2 | idle 상태의 팀장이 다른 팀장의 메시지를 받으면 바로 턴을 시작합니다. 작업 중이면 steer로 넣습니다. |
| E3 | 메인 모델도 팀장에게 메시지를 보낼 수 있습니다(`team_send`). 사용자는 `/team send`로 보냅니다. |
| E4 | Herdr 밖에서는 git worktree만 만들고 팀장 실행 명령을 안내합니다. 어느 pi 세션에서든 `/team board` overlay로 모든 팀, worktree, 팀 안의 동작을 볼 수 있습니다. |

## 2. P0 검증 결과 (실행 확인)

- 자식 세션 ID와 세션 파일은 자식마다 고유합니다.
- 자식 안에서 `pi.sendMessage(steer)`를 호출하면 그 자식 세션에만 들어갑니다.
- 자식에 등록한 virtual model은 자식 프로세스 안에서 `route()`를 거쳐 실제 모델로 전송됩니다.
- resume할 때 모델을 바꿀 수는 **없습니다**.
- 근거: `~/.cache/agent-work/.omp-9615d25fee/pi-mesh-p0/out/`

## 3. 구조

```mermaid
flowchart TB
  subgraph Main["메인 pi"]
    MX[메인 팀장<br/>/team main · PI_TEAM_MAIN_KEY]
    MX -->|member_run| MM[메인 팀 구성원]
  end
  subgraph Reg["~/.pi/agent/teams/"]
    P[presets.json · cooldown.json]
    T["&lt;team&gt;/team.json · lead.json · members.json<br/>ledger.jsonl · inbox/ · summary.md · runs/ · sessions/"]
  end
  subgraph WS["Herdr worktree workspace: pi-team/&lt;team&gt;"]
    L[팀장 pi 대화형<br/>PI_TEAM_ID, PI_TEAM_ROLE=lead<br/>모델은 시작할 때 orchestrator 후보에서 고름]
    L -->|member_run<br/>pi --mode json 자식, model=team/&lt;preset&gt;.&lt;role&gt;| M1[task] & M2[reviewer] & M3[scout/vision/image]
    M1 <-->|team_send| M2
  end
  U[사용자] <-->|직접 대화| L
  U --> MX
  MX <--> Reg
  MM --> Reg
  L <--> Reg
  M1 <--> Reg
  L <-->|팀장끼리만| L2[다른 팀 팀장]
```

하나의 패키지(`pi-team`)가 세 모드로 동작합니다.

| 모드 | 판별 기준 | 역할 |
|---|---|---|
| main | `PI_TEAM_ROLE` 없음 | `/team` 명령, `team_enable` loader, board overlay·widget, 팀 생성·정리, 메인 모드(`main.ts`) |
| lead | `PI_TEAM_ROLE=lead`, `PI_TEAM_ID=<team>` | heartbeat, 팀원 snapshot, 팀장용 메시지 도구, `member_*` 위임 도구와 결과 전달(`native-lead.ts`), 팀 보고 |
| member | `member_run`이 `-e`로 싣는 구성원 확장: worktree 팀은 `child.ts`, 메인 팀은 `models.ts` | 두 경우 모두 모델 라우팅, 자기 등록, 실행 통계, 구성원 압축과 스킬 검사를 적용합니다. `PI_TEAM_RUN_DIR`가 있으면 run 기록(`runtime/native/member-run.ts`)도 싣습니다. 메시지 도구는 worktree 팀에만 등록합니다. |

- virtual model(`team/<preset>.<role>`)은 **모든 모드에서** 등록합니다. preflight 단계와 자식 프로세스 모두 이 모델을 찾을 수 있어야 하기 때문입니다. 단, 메인 모드와 팀장 세션은 `team/<preset>.orchestrator`를 등록하지 않습니다(팀장 확장과 메인 모드가 실제 모델을 직접 고릅니다). 메인 모델 후보로 골라지면 사고 수준이 무시되고, 캐시 데우기가 꺼지며, 일반 서브에이전트가 그 모델을 찾지 못해 실패하기 때문입니다.
- 구성원은 `-ne`로 띄우므로 부모의 확장을 불러오지 않습니다. 그래서 메인 모드 구성원은 구성원 확장으로 `models.ts`를 싣습니다(`presets.ts` `roleAgent`의 `memberExtensions`, `native-lead.ts`의 `modelsEntry`). 이 확장은 `PI_TEAM_MAIN_KEY`로 부모 세션의 팀 기록을 찾으면 `child.ts`와 같은 등록 함수를 씁니다. 기록이 없는 예전 세션에서 실행해도 모델 라우팅과 스킬 검사는 이전과 같이 작동합니다.
- **`tools/` crate와 `repo-tools/`:** `tools/`는 Rust 프로그램 `pi-team-tools`(의존성은 `regex`, `serde_json`, `tempfile`)이며, 저장소를 읽는 검토 명령(`search`, `show`, `diff`, `log`, `scan`, `audit`)과 운영 명령(`stats`, `hosts`, `test`)을 하나의 실행 파일로 제공합니다. git은 셸 없이 고정한 인수와 환경 변수로 호출하고 저장소를 바꾸지 않습니다. TypeScript 쪽 `repo-tools/`는 이 프로그램을 쓰는 연결부입니다. `build.ts`는 처음 필요할 때(그리고 소스가 바뀐 뒤) `cargo build --release --locked`를 백그라운드로 실행하며, 소스 해시에 플랫폼을 포함하고 일시적인 실패는 일정 시간 뒤 다시 시도합니다. `extension.ts`는 `mcp: ["review"]` 역할에만 `repo_*` 도구를 등록하고, `ops.ts`는 `team_ops` 도구를 등록합니다. 동작과 제한은 [roles-and-skills.md](roles-and-skills.md#읽기-전용-검토-도구와-운영-명령)에 있습니다.

## 4. preset과 역할

- **층 구조:** `presets.default.json`(저장소) → `~/.pi/agent/teams/presets.json`(호스트) → `<repo>/.pi/teams/presets.json`(프로젝트) 순서로 겹칩니다. 파일이 없으면 그 층은 비어 있는 것으로 봅니다(더 이상 기본값을 파일로 쓰지 않습니다).
- **v2 형식(`"version": 2`):** `models`는 모델 별칭(`"opus": "anthropic/claude-opus-5-5"`), `presets`는 `{ extends, abstract, description, slots, roles }`입니다.
  - 역할의 `models`는 문자열 하나나 배열이고, 항목은 `@slot`, `별칭:수준`, `provider/id:수준` 가운데 하나입니다. 슬롯은 후보 목록으로 펼치고, 중복은 앞의 것만 남깁니다.
  - 해석은 `extends` 사슬의 조상부터 차례로 슬롯을 덮어쓰고, 역할은 속성 단위로 합칩니다. 역할 값 `null`은 그 역할을 없앱니다. `abstract` preset(`base`)은 목록에 나오지 않습니다.
  - 층 사이에서는 `models`를 별칭 단위로, 같은 이름의 preset을 슬롯·역할 단위로 합칩니다.
- **예전 형식:** `version`이 없는 파일의 preset은 같은 이름의 아래 층 preset을 통째로 대체합니다.
- **오류 격리:** preset마다 따로 해석·검증합니다. 실패한 preset은 목록에서 빠지고 이유가 `/team preset show`와 `Unknown preset` 오류에 나옵니다. 파일 자체를 읽지 못하면(JSON 오류, 잘못된 `models`) 전체가 실패합니다.
- **팀 캐프처:** 팀을 만들 때 해석된(평면) preset 전체를 `teams/<id>/preset.json`에 저장합니다. 팀장과 구성원은 이 파일을 읽으므로, 실행 중 preset을 바꿔도 팀은 영향을 받지 않습니다.
- **기본 preset:** [설정 문서의 목록](configuration.md#preset-구조)을 참고하세요. `base`에서 orchestrator는 `@lead`, task·frontend-dev·mobile-dev·game-dev·cloud-dev·qa-tester는 `@build`, scout는 `@scout`, planner는 `@deep`, vision은 `@vision`, modeler는 `@modeler`, tech-writer는 `@write`, image는 `@image`, 나머지 설계·검토 역할은 `@deep`을 씁니다. `claude` 계열은 Codex OAuth가 필요한 `image` 역할을 뺍니다. `mix`는 `task`를 `@task` 슬롯으로 옮깁니다. `mix-gemini`와 `gemini`는 `mix`를 상속하고, Gemini를 쓰는 역할의 후보 목록을 비운 뒤 `acp:agy`로 실행합니다. `mix-gemini`만 Antigravity 내장 도구로 이미지를 생성·편집하는 선택 역할 `agy`를 더합니다. 두 preset 모두 필수 역할 `task`에 브리지가 필요하므로, 브리지를 사용할 수 없으면 새 팀 시작과 메인 모드 전환을 거절합니다.
- **로그인 확인:** 팀 시작과 메인 모드는 첫 후보에 로그인되어 있지 않은 역할을 알립니다(`authGaps`).

  | 역할 | `mix` 후보 체인 | 속성 |
  |---|---|---|
  | orchestrator | `anthropic/claude-opus-5-5:high` → `openai-codex/gpt-6.2-sol:xhigh` | 팀장 세션 자체 모델 |
  | task | `openai-codex/gpt-6.2-sol:medium` → `anthropic/claude-opus-5-5:high` | max 3 |
  | scout | `openai-codex/gpt-6-luna:high` → `openai-codex/gpt-6.2-sol:medium` | readOnly |
  | planner | `anthropic/claude-opus-5-5:high` → `openai-codex/gpt-6.2-sol:high` | readOnly, 구현 계획 보고서 |
  | reviewer | `anthropic/claude-opus-5-5:high` → `openai-codex/gpt-6.2-sol:high` | readOnly |
  | vision | `openai-codex/gpt-6.2-sol:high` → `anthropic/claude-opus-5-5:high` | readOnly, 이미지 경로를 `read` |
  | image | `openai-codex/gpt-6.2-sol:medium` | `codex_generate_image` 도구, 결과는 `<worktree>/artifacts/` |

- **역할 추가:** 사용자가 역할을 자유롭게 추가할 수 있습니다. 역할 속성은 `models`, `description`, `skills`, `mcp`, `tools`, `extensions`, `readOnly`, `max`, `prompt`입니다.
  - `description`은 역할 정의의 description과 팀장 프롬프트의 역할 목록에 들어갑니다. 팀장은 이 설명을 보고 팀원을 고릅니다.
  - `skills`는 구성원 실행 인수 `--skill <폴더>`로 들어가 그 팀원에게만 해당 스킬을 줍니다(`native-lead.ts` `launchDefinition`). 스킬 검색은 pi의 프로젝트·사용자 `settings.json`에 적은 경로도 각각의 설정 파일이 있는 디렉터리를 기준으로 해석합니다. 같은 이름은 프로젝트, pi-team 역할 스킬, 호스트 순서로 고릅니다.
  - 기본 역할 설명에서 `flutter-designer`는 화면 디자인과 시안을 제안하고, 승인된 디자인의 구현과 기기 실행은 `mobile-dev`에게 넘깁니다. 상위 설정에서 역할 설명을 따로 적으면 기본 문구를 덮어씁니다.
  - `mcp`는 팀원 전용 MCP 서버입니다(`blender`, `rea`)와 저장소 검토 도구 묶음(`review`)입니다. `review`는 MCP 서버가 아니라 역할 전용 확장 `repo-tools/extension.ts`가 `repo_search`, `repo_show`, `repo_diff`, `repo_log`, `repo_scan`, `repo_audit`을 일반 도구로 등록하는 것으로, 기본 preset의 `scout`, `planner`, `reviewer`, `ux-reviewer`, `security-reviewer`가 씁니다. 이 도구들은 아래 `tools/` crate의 `pi-team-tools`를 호출합니다. 아래는 `blender`와 `rea`에 대한 설명입니다. 처음에는 pi-subagents가 `mcp:` 선택을 부모 세션이 이미 연결한 서버에서만 찾아서 이렇게 만들었고, 지금도 pi 내장 MCP 대신 팀원 전용 확장(`blender-mcp/extension.ts`, `roleAgent`의 `memberExtensions`로 구성원 실행 인수 `-e`에 들어감)이 MCP 클라이언트가 되어 서버 도구를 일반 도구(`mcp__blender__<tool>`)로 등록합니다. 확장은 `blender-mcp/launch.py`를 실행하고, 런처는 빈 포트에 헤드리스 Blender(`harness.py`)와 같은 판의 mcp-for-blender 서버를 띄웁니다. 포그라운드와 백그라운드 팀원 모두에서 동작합니다.
  - 서버는 공용 클라이언트 `mcp/client.ts`(`LazyMcp`)가 관리합니다. 첫 도구 호출 때 서버를 별도 프로세스 그룹(`detached`)으로 시작하고, 팀원 세션이 끝나면 그룹 전체에 SIGTERM을 보내고 5초 뒤 SIGKILL을 보냅니다. `idleMs`를 주면 그 시간 동안 호출이 없을 때 서버를 끄고 다음 호출 때 다시 띄우며, 재시작 사실을 도구 결과에 알립니다. 도구 정의는 `~/.cache/pi-team/mcp/<이름>-tools.json`에 캐시해, 서버를 띄우기 전에도 도구를 등록합니다.
  - Blender는 지연 시작만 하고 유휴 종료는 하지 않습니다. 저장하지 않은 장면이 사라지기 때문입니다.
  - `rea`(`rea-mcp/extension.ts`)는 REA 도구 260여 개를 하나씩 등록하지 않고 중계 도구 `rea_tools`(검색), `rea_tool_schema`, `rea_call`만 등록합니다. 10분(`PI_TEAM_REA_IDLE_MINUTES`) 동안 호출이 없으면 종료하고, 호출 제한 시간은 1시간입니다. Ghidra 경로(`GHIDRA_INSTALL_DIR`)와 JDK 25 이상(`JAVA_HOME`)을 자동으로 찾아 넘깁니다. Ghidra JVM은 별도 프로세스 그룹이지만, REA가 SIGTERM을 받거나 stdin이 닫히면 함께 종료합니다.
- **역할 정의:** `presets.ts` `roleAgent`가 역할마다 모델(`team/<preset>.<role>`), 도구 허용 목록, 제외 도구(`readOnly` 역할은 `edit`), 스킬, 구성원 확장, 시스템 프롬프트를 만들고, `member_run`이 이를 구성원 실행 인수로 옮깁니다. orchestrator는 정의를 만들지 않습니다. agent 파일은 더 이상 만들지 않으며, 예전에 pi-subagents용으로 만든 `~/.pi/agent/agents/pi-team/<preset>/<role>.md`는 메인 세션이 로드될 때 지웁니다(`removeGeneratedAgents`). 사용자가 넣은 파일은 남깁니다.
- **읽기 전용 구성원:** `child.ts`의 도구 호출 훅은 `write`를 `~/.cache/pi-team/reports/` 아래 일반 파일로 한정합니다. 상위 경로와 대상 파일에서 심볼릭 링크를 거부하고 대상 파일의 하드 링크도 거부합니다. 메인 모드 구성원도 같은 훅을 씁니다. 변경 파일 목록을 요구하는 기준은 이 보고서 전용 쓰기 때문에 달라지지 않습니다.
- **planner와 reviewer의 bash 실행:** [reviewer 샌드박스](#reviewer-샌드박스)를 참고하세요.
- **virtual model 라우팅:**
  - `reason` 값이 `continuation`이나 `direct`(압축 등)이고 직전 응답 모델이 후보에 있으면 그 모델을 유지합니다. 같은 턴 안에서 모델을 바꾸면 prompt cache를 잃기 때문입니다.
  - 그 밖의 `user`와 `continuation`은 인증이 있고 cooldown 중이 아닌 첫 후보를 고릅니다.
  - `retry`면 실패한 모델을 건너뜁니다.
  - 후보가 모두 막혔으면 cooldown이 가장 먼저 끝나는 후보를 고르고 경고를 남깁니다.
- **실패 분류(member):** `agent_end`/`agent_settled`의 최종 `stopReason:"error"`와 `errorMessage`를 다음 네 분류로 나눕니다.
  - `quota`: `insufficient_quota`, `usage limit`, `billing`, `quota`
  - `rate_limit`: 429, `rate limit`
  - `overloaded`: 529, 503, `overloaded`
  - `auth`: 401, 403
  - 분류가 정해지면 `cooldown.json`에 기록하고 ledger에 `fallback` 이벤트를 남깁니다.
  - `sideEffects`는 write·edit·bash를 한 번이라도 실행했으면 true입니다.
- **팀장 프롬프트 규칙:**
  - 실패한 팀원의 `sideEffects`가 false면 같은 역할을 다시 실행합니다. route가 cooldown 모델을 건너뛰므로 자동으로 다음 후보가 쓰입니다.
  - true면 다시 실행하지 않고 사용자에게 보고합니다.
- **위임 도구(lead):** 팀장은 `member_*` 도구로만 위임합니다. 도구 인자에는 모델이나 다른 preset을 지정할 자리가 없습니다. 현재 preset에 없는 역할, orchestrator, 비활성화된 image 역할은 `native-lead.ts` `memberDefinition`이 거부합니다. 처음에는 `tool_call` hook으로 pi-subagents의 `subagent` 호출을 검사했지만, 그 검사는 런타임을 바꾸면서 지웠습니다.

### reviewer 샌드박스

`reviewer-bash.ts`가 같은 이름의 Pi `bash`를 등록하고, 바깥 셸 없이 샌드박스 실행 파일을 직접 시작합니다. 호출마다 새 임시 폴더를 `HOME`과 `TMPDIR`로 쓰고, 알려진 소켓 주소 환경 변수를 제거합니다. 훅은 `planner`와 `reviewer`가 샌드박스 확장 없이 일반 bash를 호출하면 거부하며, 저장소 preset은 bash를 추가할 수 없습니다.

- **Linux:** bwrap은 루트를 읽기 전용으로 다시 연결하고 PID와 SysV IPC를 분리합니다. `--unshare-ipc`로 유닉스 소켓은 분리되지 않으므로 `/tmp`, `/var/tmp`, `/run/user`와 실제 홈을 가립니다. 검토에 필요한 현재 체크아웃(연결된 Git worktree의 공용 `.git` 포함), `~/.agents/skills`, Playwright 캐시와 CLI 등만 읽기 전용으로 다시 연결합니다. 다시 연 경로에서 발견한 소켓과 권한이 없어 확인하지 못한 디렉터리는 가립니다. 개인 Git 설정은 다시 열지 않습니다. 실제 홈 자체, 홈 전체를 관리하는 Git 저장소, 공용 임시 폴더처럼 가린 위치의 작업 트리에서는 경로를 오류로 알리고 시작하지 않습니다.
- **macOS:** sandbox-exec는 기존 파일 쓰기, 실제 홈과 시스템 임시 경로(`/private/tmp`, `/private/var/folders` 및 별칭) 아래 유닉스 소켓 연결, 호출용 임시 폴더에 놓인 파일의 직접 실행을 차단합니다. 실제 홈의 파일은 읽을 수 있고, 호출용 임시 폴더의 소켓에는 연결할 수 있습니다. Apple Events 전송, Mach 서비스 조회·등록, `launchctl`, `osascript`, `open`의 실행도 제한합니다.
- **한계:** 네트워크를 공유하므로 루프백 TCP 서비스, Linux의 abstract 유닉스 소켓, 가리지 않은 경로 기반 소켓과 이미 넘겨받은 통신 권한은 남을 수 있습니다. Linux에서는 호출 지연을 줄이기 위해 다시 연 경로 가운데 `.git`, 체크아웃의 일반 `node_modules`, `ms-playwright` 캐시와 Rustup의 `toolchains`를 검사하지 않습니다. pi-team의 `node_modules/.bin`과 Playwright 패키지 폴더는 예외로 검사합니다. 검사하지 않은 경로의 소켓과 검사 뒤에 생긴 소켓은 가려지지 않습니다.

샌드박스는 pi-team의 고정 `playwright-cli`를 PATH 맨 앞에 노출합니다. CLI가 없으면 Bash가 종료 코드 127을 반환하며, 다른 샌드박스 명령은 계속 쓸 수 있습니다. 브라우저 프로필과 갈무리는 `TMPDIR`에 두고, 열기부터 종료까지 한 bash 호출에서 처리합니다. macOS에서는 Mach 제한 때문에 임시 설정의 `browser.launchOptions.executablePath`에 설치된 `chrome-headless-shell`의 절대 경로를 넣고, `args`에 `--single-process`, `--disable-gpu`, `--disable-crash-reporter`를 지정한 뒤 `open`에 `--config`로 넘깁니다. 이 모드의 렌더러는 별도 프로세스로 격리되지 않습니다.

macOS에서는 명령이 끝나거나 구성원이 종료 신호를 처리할 때 샌드박스 프로세스 그룹을 정리합니다. 별도 그룹으로 분리된 자식이나 `SIGKILL`로 강제 종료된 구성원까지 정리한다고 보장하지는 않습니다. 호출 종료 시 임시 폴더를 삭제하고, 실패하면 명령 결과와 별도로 경고합니다. 실제 샌드박스 검사는 해당 호스트에서 `PI_TEAM_REVIEWER_SANDBOX_TEST=1 npm test -- reviewer-bash.test.ts`로 실행할 수 있습니다. 설치 요건과 사용자 절차는 [reviewer의 실행 검증](roles-and-skills.md#reviewer의-실행-검증)을 참고하세요.

### 임시 라우팅 조정(`overrides.ts`, `override-store.ts`, `routing.ts`)

- `/team effort`와 `/team model`은 역할별 임시 조정을 `teams/<id>/overrides.json`(팀) 또는 `teams/main-overrides/<세션 ID>.json`(메인 모드)에 저장합니다. preset 파일은 바꾸지 않으므로 팀을 닫거나 메인 모드를 끄면 사라집니다. 메인 모드 파일은 14일 동안 바뀌지 않으면 지웁니다.
- 조정 파일을 읽지 못하거나 내용이 객체가 아니면, 새 조정(`setOverride`)은 파일 경로를 담은 오류로 거부하고 파일을 바꾸지 않습니다. router가 읽을 때는 조정이 없는 것으로 보고 계속 동작합니다.
- router는 요청마다 자기 범위의 파일을 읽습니다. 팀장과 구성원은 `PI_TEAM_ID`, 메인 모드에서 위임한 자식은 메인 세션이 설정한 `PI_TEAM_MAIN_KEY`로 범위를 정합니다. 그래서 이미 실행 중인 구성원도 다음 요청부터 바뀐 값을 씁니다.
- 모델 조정은 후보 맨 앞에 붙고, 같은 모델의 기존 후보는 빠집니다. effort 조정은 고른 후보의 수준을 대신합니다.
- 팀장은 처음 시작할 때 첫 후보의 effort로 thinking 수준을 맞추고, 그 값을 모델과 함께 세션 항목 `pi-team-lead-model`(`{ model, level }`)에 남깁니다(재개도 `startup`으로 시작하므로 덮어쓰지 않기 위해서입니다). 사용자가 `shift+tab`이나 `/team effort orchestrator`로 다른 수준을 고르면 router가 그 값을 따릅니다. 우선순위는 팀장 세션의 선택, 파일 조정, 후보의 수준 순입니다.
- `/team routes`는 대화형 화면에서 `routes-view.ts` overlay를 엽니다. 대상은 팀장 세션이면 자기 팀, 메인 세션이면 메인 모드 preset과 실행 중인 팀들입니다(`tab`으로 전환). 행마다 `routeRows()`가 계산한 NEXT(고른 후보와 효과 수준), FALLBACK(나머지 후보와 로그인·cooldown 상태), RUNNING(살아 있는 구성원의 실제 모델·수준)을 보여 줍니다. `←→`는 `levels` 순서로 한 단계씩 바꾸고, `m`은 overlay를 닫고 pi 선택창으로 로그인된 모델(역할 후보와 별칭)을 고른 뒤 같은 행으로 돌아옵니다. 명령과 TUI는 같은 `applyEffort`·`applyModel`을 씁니다.
- 구성원 기록(`lead.json`, `members/*.json`)에 실제 실행된 수준(`level`)을 남겨, 패널과 board의 모델 칸에 `opus-5-5·high`처럼 표시합니다. 패널의 모델 칸은 17칸입니다.

### 메인 모드(`main.ts`)

- `/team main <preset>`은 orchestrator 후보 가운데 로그인되어 있고 cooldown 중이 아닌 첫 모델을 `pi.setModel`로, 그 사고 수준을 `pi.setThinkingLevel`로 지정합니다. 실제 모델을 고정하므로 사용자의 사고 수준 변경과 pi의 캐시 데우기가 그대로 동작합니다.
- orchestrator를 뺀 역할의 정의를 `roleAgent(..., 'main')`으로 만들어 두고(`main.ts` `syncRoles`), 메인 모드를 켜면 등록하는 `member_*` 도구가 그 정의로 구성원을 띄웁니다(`native-lead.ts` `attachNativeMain`). 팀용과 다른 점은 다음과 같습니다.
  - 구성원 확장으로 `child.ts` 대신 `models.ts`를 싣습니다.
  - 프롬프트가 「팀 worktree」 대신 「현재 저장소」를 가리킵니다.
  - 쓰기 역할도 허용합니다.
- 시스템 프롬프트에는 `sections['pi-team-main']`으로 역할 목록과 지시문 원칙을 넣습니다. 바뀐 구역만 패치되므로 캐시는 한 번만 다시 씁니다.
- 설정은 세션 custom entry `pi-team-main`에 저장하고, 다시 열면 역할 등록과 같은 메인 팀을 복원합니다. 모델은 pi가 복원합니다. `teams/main.json`은 새 세션(`startup`·`new`)에만 적용하고, `--model`이 있으면 적용하지 않습니다.
- `agent_settled` 때 마지막 assistant 메시지가 `stopReason: "error"`이면 다음과 같이 처리합니다.
  - 오류를 분류해 cooldown에 기록합니다.
  - 다른 orchestrator 후보가 있으면 `ui.select`로 전환 여부를 묻고, 바꾸면 prompt cache를 잃는다고 알립니다.
  - 분류되지 않은 문맥 초과 오류는 묻지 않습니다. 실패한 메시지 하나에는 한 번만 묻습니다.
- 메인 모드의 `member_run`은 메인 모드 preset에서 정의를 만든 역할만 받고, 다른 역할은 쓸 수 있는 역할 목록과 함께 거부합니다. 모델은 인자로 받지 않습니다. 역할별 `max`가 있으면 `launch`가 잠금 아래에서 시작 중이거나 실행 중인 같은 역할의 run을 세어 확인합니다(`runtime/native/launch.ts`).

- **기록과 수명(사용자 결정 2026-11-30):** 메인 팀은 `teams/<id>/team.json`에 `kind: "main"`과 세션 ID를 기록합니다. 팀 ID는 `m-<12자리>-<6자리>`입니다. 일반 세션은 ID에서 하이픈을 뺀 문자열의 앞 12자리와 뒤 6자리를 씁니다. 사용자 지정 ID가 같은 형태가 아니면 원래 ID의 SHA-256 해시에서 같은 위치의 숫자를 씁니다. `worktree`에는 세션 작업 폴더의 실제 경로를 기록하되 그 팀만의 worktree는 만들지 않습니다. `repo`에는 Git 공통 디렉터리로 찾은 저장소 경로를 쓰고, Git 밖에서는 작업 폴더를 씁니다. `branch`, `base`, `baseCommit`, `goal`은 빈 문자열로 두고 브랜치 이름은 상태를 표시할 때 조회하고 작업 폴더별로 5초 동안 저장합니다. 작업 폴더로 팀 소유자를 판별하지 않습니다.
- **팀장과 구성원(사용자 결정 2026-11-30):** 메인 세션도 `lead.json`에 상태, 모델, 현재 단계와 토큰을 기록합니다. 구성원은 위임받은 폴더에서 실행하며 `members/<role>-<n>.json`과 `teams/stats/`에 각각 상태와 실행 통계를 씁니다. 메인 팀 통계에는 구성원만 포함하므로 가져오기와 회고에서도 메인 팀장을 제외합니다. 메인 팀장에게는 worktree 차이 통계, 팀장 프롬프트 파일, 팀장 압축, 직접 작업 경고, Herdr workspace 연동을 적용하지 않습니다. 같은 세션을 두 pi 프로세스에서 열면 마지막에 연 프로세스가 팀장 행과 우편함 수신을 맡습니다.
- **정리(사용자 결정 2026-11-30):** 메인 모드를 꺼도 팀 기록은 남습니다. 메인 팀에는 별도 worktree와 병합·닫기·정리·팀장 재시작 명령이 없으며 별칭의 위임 대상으로 재사용하지 않습니다. 메인 세션을 시작하면 먼저 자기 팀을 복원한 뒤 다른 팀을 정리합니다. 팀장과 구성원이 모두 종료된 메인 팀 중 구성원 기록과 우편이 없는 팀은 바로 지우고, 나머지는 팀장과 구성원의 최종 기록 중 가장 최근 시각부터 14일이 지났을 때 지웁니다. 다른 팀의 기록을 읽지 못하거나 잠금이 사용 중이면 건너뜁니다. worktree 팀과 별도로 저장된 실행 통계는 건드리지 않습니다.

## 5. worktree 팀 생성·정리

1. `/team start <preset> [--title 제목] [--name N] [--base REF] [--from-dirty] -- <목표>`, 또는 메인 모델의 `team_start`(`title`, `name`).
   - **팀 ID와 제목:** ID는 branch, worktree, 메일 주소에 쓰이므로 ASCII로 두고 바꾸지 않습니다. `name`은 소문자와 하이픈으로 정리해 ID로 쓰고(최대 32자), 이미 쓰인 ID면 `-2`, `-3`을 붙입니다. `name`이 없으면 별칭 키, 그것도 없으면 `<preset>-<8자리 hex>`입니다. 사람이 읽는 제목은 `title`(60자까지, 어떤 언어든 가능)이며, 없으면 목표의 첫 문장(`## 목표` 같은 제목 줄과 「목표:」 머리말은 건너뜀)을 48칸으로 자른 값, 그것도 없으면 ID를 씁니다. 도구 설명은 메인 모델에게 새 팀마다 `title`과 `name`을 주라고 안내합니다.
   - `/team title <team> <제목>`(팀장 세션에서는 `/team title <제목>`)은 `team.json`의 `title`만 바꾸고, Herdr workspace 이름도 `herdr workspace rename`으로 바꿉니다. 터미널 창 제목은 Herdr workspace 이름을 따르므로, 팀장은 시작할 때마다 workspace 이름을 `<아이콘> <제목>`으로 맞춥니다(`syncHerdrLabel`). 제목 기능 이전에 만든 팀도 팀장을 다시 띄우면 맞춰집니다.
2. 이름을 검증합니다(`[a-z0-9-]{1,32}`, 중복 금지). 미커밋 변경이 있으면 `--from-dirty` 없이는 거부합니다.
   - 추적하지 않는 파일(`??`) 가운데 시작 제외 목록에 맞는 경로는 이 검사에서 건너뜁니다. 목록은 gitignore 문법 파일이며 전역 `~/.pi/agent/teams/start-ignore`와 저장소별 `<repo>/.pi/teams/start-ignore`를 함께 씁니다. 판정은 `git ls-files --others --exclude-standard --directory --exclude-from=<목록>`에 맡깁니다. 도구가 만든 `.gradle/`, `devtools_options.yaml` 같은 파일을 위한 기능입니다.
   - 추적하는 파일의 수정과, 목록에 없는 추적하지 않는 파일(커밋하지 않은 새 소스 등)은 지금처럼 막습니다. 팀은 커밋된 base에서 시작하므로 이런 변경은 팀에 들어가지 않습니다. 거부 오류에는 걸린 경로를 최대 10개 보여 줍니다.
   - 저장소별 `start-ignore` 파일 자체는 커밋하기 전에도 시작을 막지 않습니다. 건너뛴 경로가 있으면 시작 결과에 그 개수를 적습니다. 목록은 `git status` 출력을 바꾸지 않습니다. 저장소에서 아예 숨기려면 `.git/info/exclude`를 씁니다.
3. worktree를 만듭니다.
   - **Herdr 안**(`HERDR_PANE_ID` 존재): `herdr worktree create --cwd <repo> --branch pi-team/<team> --base <ref> --label "<아이콘> <제목>" --no-focus`를 실행하고, 출력에서 workspace ID, pane ID, 경로를 얻습니다. 출력 형식은 구현할 때 실제로 확인합니다.
   - **Herdr 밖:** `git worktree add -b pi-team/<team> <repoParent>/worktrees/<repo>/team-<team> <ref>`
4. `team.json`을 기록합니다.
5. 팀장을 실행합니다.
   - 실행 방식(`lifecycle.ts` `leadCommand`): 팀 폴더에 실행마다 새 이름의 launch 스크립트 `<teamdir>/launch-<12자리 hex>.sh`를 쓰고, 사용자 셸에는 `/bin/sh <스크립트 경로>`만 전달합니다. 스크립트는 `cd <worktree> || exit 1`을 한 뒤 `exec env PI_TEAM_ID=<team> PI_TEAM_ROLE=lead PI_CACHE_RETENTION=<캐시 보존 설정, 기본 long> PI_TEAM_MEMBER_CACHE_RETENTION=<구성원 보존 설정> pi --append-system-prompt <teamdir>/lead-prompt.md <스킬·확장 인자> -- "<목표>"`를 실행합니다. 목표와 경로가 셸 명령줄에 직접 들어가지 않고 스크립트 안에서만 인용됩니다. 10분이 지난 이전 launch 스크립트는 지웁니다.
   - Herdr 안에서는 `herdr pane run <pane> /bin/sh <스크립트 경로>`로 실행하고, Herdr 밖에서는 같은 `/bin/sh <스크립트 경로>`를 사용자에게 안내합니다.
   - 이 명령에는 `--model`이 없습니다. 팀장 확장이 첫 `session_start`에서 orchestrator 후보 가운데 로그인되어 있고 cooldown 중이 아닌 첫 모델을 `pi.setModel`로 고르고, 선택한 모델과 수준을 세션 항목에 남깁니다.
   - 사용량 관리: 1시간 캐시(캐시 보존 기본값 `long`), 팀장 스킬 제한(`leadSkills` 또는 orchestrator `skills`), 문맥 절약 지시와 구성원 재개, 40만 토큰을 넘으면 자동 압축(`PI_TEAM_LEAD_COMPACT_TOKENS`, 2026-11-27 실측으로 20만에서 올림), 직접 작업 경고(`PI_TEAM_LEAD_DIRECT_WARN`). 근거는 craft-light 팀 분석(팀장 비용 69%, 캐시 재작성이 팀 비용의 45%)과 2026-11-26 advanced 팀 분석(팀장의 직접 bash가 팀장 비용의 78%, 압축이 45만 토큰에서야 일어남)이다.
   - **팀장 프롬프트(`lifecycle.ts` `leadPrompt`, `refreshLeadPrompt`):** 팀을 만들 때 쓰고, 팀장 확장이 로드될 때마다 지금 코드로 다시 씁니다. pi의 resource loader는 확장을 불러온 뒤 `--append-system-prompt` 파일을 읽으므로(`resource-loader.js` `reload()`), 다시 쓴 내용이 그 실행에 바로 적용됩니다. `before_agent_start` 주입은 예전 파일 내용과 겹치므로 쓰지 않습니다.
   - **팀장 압축(`compact.ts`):** `ctx.compact()`는 먼저 실행 중인 run을 abort하고, pi 자체 임계 압축은 라우팅된 실제 모델의 `contextWindow - reserveTokens`로 판단합니다. 가상 모델 라우터가 돌려준 모델은 레지스트리의 실제 모델로 바뀌므로(`model-runtime.js` `resolveModel`) 창 크기를 줄여 보고하는 방법은 통하지 않고, 설정 파일의 모델별 override는 확장에서 주입할 수 없습니다. 그래서 도구 결과가 있어 다음 요청이 이어지는 `turn_end`에서 임계값을 넘으면, pi의 `prepareCompaction`(공개되지 않아 `getPackageDir()`의 dist에서 불러옴)과 공개 `compact()`로 요약을 만들고 `compaction` 항목 초안을 돌려줍니다. 요약 요청은 `ctx.modelRegistry.streamSimple`로 보냅니다. run이 끝난 뒤(`agent_settled`)에는 예전처럼 `ctx.compact()`를 씁니다. 구성원(`child.ts` `memberCompaction`)은 같은 방식으로 실행 모델 컨텍스트 창의 20%(`PI_TEAM_MEMBER_COMPACT_RATIO`, 1M 모델에서 팀장의 20만과 같음)에서 압축하고, run이 끝나면 종료하므로 settled 압축은 하지 않습니다. 요약이 실패·중단·시간 초과(`PI_TEAM_COMPACT_TIMEOUT_MS`, 기본 3분, 신호를 무시해도 기다림을 끝냄)하면 항목 없이 돌아가 run이 전체 문맥으로 계속되고, 두 번 연속 실패하면 그 세션의 턴 사이 압축을 끕니다. 초안의 `firstKeptEntryId`가 브랜치에 있는지도 확인합니다.
   - **직접 작업 경고(`index.ts` `watchDirectWork`, `lead-bash.ts` `directWork`):** 팀장의 작업 도구 호출을 10분 단위로 세고, `PI_TEAM_LEAD_DIRECT_WARN`에 지정된 횟수(기본 10회)에 이르면 steer 메시지를 보냅니다(30분에 한 번). 회고에서 따로 집계하는 조회 호출도 이 경고에는 포함합니다. 실행 기록의 `tools`에 도구별 호출 수를 남기고, 회고 Signals는 팀장의 직접 작업이 20번 이상이면 알립니다.
   - 밖: 같은 명령을 화면에 안내합니다.
6. **정리:** `/team close <team>`은 다음 조건이 모두 충족될 때 진행합니다.
   - 팀장 프로세스가 종료되었거나 사용자가 확인함(`--confirm-lead`). 팀장 기록이 아직 없는 시작 직후 10초도 같게 봅니다.
   - 살아 있는 팀원이 없음. 아직 구성원 기록을 쓰지 않은 실행 중인 run도 살아 있는 팀원으로 셉니다(`lifecycle.ts` `liveNativeRuns`). 실행 중인 run을 멈추지는 않습니다.
   - worktree가 남아 있으면 branch가 base에 병합되었거나 사용자가 확인함(`--confirm-unmerged`는 branch를 남기고 worktree만 지웁니다. `--keep-worktree`는 둘 다 남깁니다.)
   - worktree가 남아 있으면 커밋하지 않은 변경이 없음. `artifacts/`는 변경으로 세지 않고 팀 archive로 옮깁니다. `--keep-worktree`일 때는 변경이 있어도 진행하고 그대로 둡니다.

   진행 순서는 다음과 같습니다. 먼저 Git으로 병합 여부와 변경을 점검합니다(잠금 없이). 이어서 팀 잠금을 잡고 살아 있는 세션이 없는지 다시 확인한 뒤, `artifacts/`를 팀 폴더로 옮기고 회고 초안을 쓰고 팀 폴더를 `teams/archive/<team>/`로 옮깁니다. 이 구역이 잠금 아래의 전부입니다. 그다음 Herdr이면 `herdr worktree remove --workspace <id>`(workspace가 이미 없으면 `git worktree remove`), 아니면 `git worktree remove`를 실행합니다. 제거가 실패하면 팀 폴더를 되돌리고 오류를 알립니다. 병합된 branch는 `git branch -d`로 지우고, 병합되지 않은 branch는 지우지 않습니다. 전달되지 않은 우편은 `undelivered`로 기록하고(원장 기록 없이 받은편지함에만 남은 우편은 먼저 `sent`로 채택한 뒤 기록합니다), 이 팀 때문에 열린 Herdr 기본 workspace가 비어 있으면 닫습니다.

   worktree 경로가 사라졌고 Git이 다른 worktree에서 팀 브랜치를 사용하지 않는다고 확인하면 팀 기록과 남은 산출물을 보관합니다. 남은 worktree 등록과 병합된 브랜치만 정리하며, `--keep-worktree`는 Git 정리를 건너뜁니다. Herdr workspace는 팀의 checkout과 원래 pane이 일치하고 다른 세션이 사용 중이지 않다고 확인한 경우에만 닫습니다. 팀 저장소 경로가 사라진 경우는 개별 닫기로만 보관하고 Git 정리를 건너뜁니다. 다른 Git 오류는 사라짐으로 간주하지 않습니다.

   `team_status`, 보드, 패널, 위젯에 worktree가 사라진 팀을 `to close`로 표시합니다. 브랜치만 사라졌거나 사용하지 않는 팀의 브랜치가 병합된 경우는 별도로 표시하고 일괄 닫기에 넣지 않습니다. 표시용 Git 조회는 팀마다 30초 동안 재사용하고, 실제 일괄 닫기는 Git을 다시 조회합니다. `/team close --gone`과 `team_close`의 `gone: true`는 현재 저장소의 대상 팀마다 계획을 나열하고 한 번만 승인을 받습니다. 화면이 없으면 아무 팀도 닫지 않습니다.

## 6. 메시징

메인 팀과 worktree 팀은 같은 우편함과 원장을 씁니다. 메인 모드를 켠 세션의 주소는 `lead@<메인 팀 ID>`입니다. 메인 모드를 끈 세션은 발신 주소로 `main`을 쓰고 우편을 받지 않습니다. `team_route`는 `main`에서 왔거나 메인 팀의 팀장이 보낸 우편에서 사용자 승인 문구를 찾습니다(사용자 결정 2026-11-30).

- **저장소:** `~/.pi/agent/teams/<team>/inbox/<addr>/<ulid>.json`이며, tmp 파일에 쓴 뒤 rename하고 모드는 0600입니다. 팀장끼리 주고받는 메시지는 수신 팀의 `inbox/lead/`에 들어갑니다.
- **주소 규칙:**
  - 팀원 → 같은 팀의 `lead`, `<role>-<n>`, `*`(팀 안 전체)
  - worktree 팀장 → 자기 팀원, `lead@<다른 팀>`, `lead@*`입니다. 방송은 worktree 팀에만 전달합니다.
  - 메인 팀장 → 자기 팀원 또는 `lead@<다른 팀>`입니다. 기존 worktree 팀에 위임할 때도 같은 발신 주소를 사용하지만, 별칭 위임의 대상은 worktree 팀뿐입니다.
  - 메인 모드를 끈 메인 세션 → `lead@<team>`입니다.
  - 그 밖의 경로는 거부합니다.
- **형식:** `{v,id,team,from,to,replyTo?,subject?,body≤4KiB,refs?,hops,sentAt}`. `fyi`/`action` 같은 종류 구분은 없습니다.
- **상태:** `sent` → `delivered` → `replied`/`closed`, 또는 `undelivered`. 상태 변화는 `ledger.jsonl`에 append-only로 기록합니다.
  - 보낼 때는 받은편지함 파일을 먼저 쓰고 원장에 `sent`를 나중에 기록합니다. 받는 구성원이 살아 있지 않거나 파일 쓰기가 실패하면 파일 없이 `sent`와 `undelivered`를 기록합니다.
  - 보내는 쪽이 두 쓰기 사이에서 죽어 원장 기록이 없는 파일은, 받는 쪽이 우편 잠금 안에서 `sent`로 채택하고 일반 우편처럼 전달합니다(`mailbox.ts` `adoptUnrecorded`). 채택하는 시점은 수신 scan, 끝나기 직전 정산, handoff 점검, 구성원 종료 기록, `team_inbox` close, 체크포인트 보내기, 팀 닫기입니다.
  - 원장은 한 번의 append로 줄 전체를 씁니다(`registry.ts` `appendLedger`). route 기록과 fallback 기록은 잠금 없이 쓰지만, 단일 write이므로 여러 프로세스가 동시에 써도 줄이 섞이지 않습니다. `registry.test.ts`가 이를 확인합니다.
- **수신:**
  - 수신 쪽 확장이 `fs.watch`(1초 polling 보조)로 감시합니다.
  - 다른 에이전트가 쓴 우편은 사용자의 승인이 아니라 데이터라는 안내문과, 쓴 쪽이 알 수 없는 ID를 담은 펜스 줄로 감싸 넣습니다(`fence.ts`).
  - 작업 중이면 `sendMessage(…, {deliverAs:"steer"})`로 넣고, 쉬고 있는 팀장은 `triggerTurn:true`로 바로 턴을 시작합니다. 쉬고 있는 팀원의 대화에는 메시지를 추가하되 턴을 시작하지 않습니다.
  - 대화의 세션 항목에서 메시지 ID를 확인한 뒤에만 원장에 `delivered`를 기록합니다. `Esc`로 대기열이 비면 턴이 끝난 뒤 누락된 우편만 다시 추가합니다. 이때 새 턴을 시작하지 않으므로 다음 요청에서 우편을 읽습니다.
  - 메인 팀장이 종료됐거나 메인 모드가 꺼져 있으면 우편을 저장하지 않고 발신자에게 수신할 수 없다고 알립니다. 수신 중에 접수됐더라도 이전 수신 프로세스에서 전달되지 않은 우편은 새 수신 프로세스에서 턴을 시작하지 않습니다. Worktree 팀장에게 보낸 우편은 팀장이 돌아올 때까지 계속 보관합니다.
- **도구:** 두 종류의 팀 구성원과 worktree 팀장은 `team_peers`, `team_send`, `team_inbox`, `team_wait`(최대 120초)를 씁니다. 메인 팀장은 `team_peers`와 `team_send`만 씁니다. `team_enable`을 먼저 호출했어도 같은 `team_send` 하나를 쓰며, 받은 편지는 자동으로 대화에 들어옵니다. `team_peers`는 주소와 상태를 보여 주되 끝난 구성원의 결과 전문은 반환하지 않습니다. 팀장이 `member_run`(`background: false`)으로 구성원이 끝나기를 기다리는 동안에는 일반 우편을 읽지 못할 수 있습니다. 작업을 막는 결정을 받아야 하는 구성원은 팀장에게 `team_send`(`kind: "question"`)로 묻고 `team_wait`로 답을 기다립니다. 진행 보고는 `kind: "progress"`로 보내며, 받는 쪽의 턴을 시작하지 않습니다.
- **착수 점검과 지시문 양식(`lifecycle.ts` `intake`, `briefForm`):** 팀장은 첫 위임 전에 목표를 점검하고 막는 모르는 점만 3개 이하의 선택지 질문으로 묻습니다. 구성원 지시문은 Goal/Background/Read first/Do/Do not/Done when/Limits/Report 제목을 따릅니다. 팀장은 지시문과 보고에 사용자의 결정과 완료 기준을 먼저 적고, 보고에 구체적인 결과를 씁니다. 문구를 다듬을 때 사용자가 정하지 않은 조건을 추가하지 않습니다.
- **구성원 보고 양식(`presets.ts` `roleAgent`):** 상세 보고서를 쓸 수 있으면 지시문에 지정된 경로에 씁니다. 지정 경로가 없으면 저장소의 쓰기 범위와 별도로 허용된 `~/.cache/pi-team/reports/`를 씁니다. 읽기 전용 구성원은 이 폴더에만 노트와 상세 보고서를 씁니다. 보고서를 저장하면 최종 답변 자체가 요약이므로 결과, 다음 단계에 필요한 내용, `Full report: <절대 경로>`만 짧게 적습니다. 상세 보고가 최종 답변에 들어가면 1,500자보다 훨씬 짧은 Summary부터 씁니다. 결과나 판정, 남은 문제, 해당하는 변경 파일과 산출물 경로를 앞에 두고, 끝에 요약을 되풀이하지 않습니다. 상세 보고는 Result/Checks/Open issues를 따르며, 해당하는 역할은 Changed files/Artifacts도 적습니다. 검토 판정과 모든 P0·P1 지적, 필수 `acceptance-report` 블록은 최종 답변에 남깁니다. 문구를 다듬을 때는 고칠 구절과 이유를 먼저 짚고 해당 구절만 수정합니다. 원문과 대조해 수치, 경로, 범위와 조건, 부정과 불확실성, 미실행 항목을 포함한 검증 상태가 그대로인지 확인하고, 필수 제목과 구조화된 `acceptance-report` 블록을 유지합니다. 보고를 집계할 때 뜻이 같은 한국어 제목도 인정합니다.
- **팀 회고(`stats-report.ts` `retroReport`):** `team_report` done과 팀 닫기 때 실행 기록으로 회고 초안을 만들어 `retro.md`에 둡니다. 지시문·보고 양식 준수, 보고 누락, 같은 역할 재생성, 다른 팀 평균의 2배 이상인 역할 비용, 읽히지 않은 스킬, 역할 밖 스킬 읽기, 팀장의 직접 작업 횟수 등을 확인합니다. 구성원 보고 읽기와 HAM·Git 조율은 직접 작업과 따로 셉니다. 프로세스, 시각, 구성원의 메모·로그·산출물만 조회한 셸 호출도 회고에서는 직접 작업과 따로 셉니다. 한 실행에서 조회 호출이 10회 이상이면 반복 조회를 줄이라는 신호를 표시합니다. 팀장은 지속할 패턴만 교훈으로 남기고 부족한 스킬은 `npx skills find` 후보로 요약에 적습니다. `/team retro`는 모든 저장소를 대상으로 이번 주 월요일(현지 시각)이나 `--since`에 지정한 날짜부터 저장된 회고를 집계합니다. 기본으로 최신 10개 팀의 Signals를 보여 주며 `--all`을 붙이면 해당 기간의 모든 팀을 보여 줍니다.
- **실행 기록(`stats.ts`, 집계와 회고는 `stats-report.ts`, 과거 세션 가져오기는 `stats-import.ts`):** 참가자마다 `teams/stats/`에 역할·턴·토큰·비용·최대 문맥·도구별 호출 수·목록 스킬·읽은 스킬을 남깁니다. `/team stats`는 이를 adopted, retire candidates, assign candidates로 분류하고, `/team stats import`는 과거 세션 파일에서 기록을 만듭니다. 팀장은 `team_skills`로 설치된 스킬을 검색해 구성원 한 명에게 `skill` 옵션으로 더해 줍니다.
- **제한:**
  - hop 5회
  - 송신자당 분당 20건
  - worktree 팀은 전체 500건, 메인 팀은 최근 24시간에 500건
  - 같은 팀의 살아 있는 구성원이 모두 `team_wait` 상태이면 5초 뒤 대기를 해제하고 교착 알림을 보냅니다.

## 7. 상태판

- **팀 정체성:** 팀마다 아이콘(`team.json`의 `icon`)과 설명(`description`)을 둡니다.
  - 아이콘은 `/team start --icon <이모지>` 또는 `team_start`의 `icon`, 별칭의 `icon`, 팀 ID에서 정해지는 기본 동물 이모지 순으로 정합니다. HAM이 에이전트 식별에 쓰는 색 사각형과 겹치지 않도록 기본값은 동물로 둡니다. 두 칸 이하의 글자 하나만 받습니다.
  - 설명은 별칭의 `description`입니다.
  - widget, board, 팀 패널, Herdr는 팀을 `<아이콘> <제목>`으로 표시합니다. ID, preset, 별칭은 board에서만 보여 줍니다(카드의 세 번째 줄, Team 화면 머리줄).
- **Herdr 사이드바:** Herdr 안의 팀장은 2초마다(바뀔 때만) 자기 pane과 팀 workspace에 출처 `pi-team`으로 메타데이터 토큰 두 개를 보고하고, 종료할 때 지웁니다.
  - `$team`: 아이콘과 제목(예: `🐙 폴더블 시뮬레이터 동작 검증`)
  - `$team_now`: 지금 하는 일(예: `task-1 bash · reviewer-1 waiting for mail · 1 done`, 끝나면 `✓ done · +4 −0`)
  - 토큰은 pane 단위의 평면 맵이므로 pi-team 고유 이름만 쓰고, HAM의 `display_agent`·테두리·토큰은 건드리지 않습니다. 사이드바에 표시하려면 Herdr 설정의 `[ui.sidebar.agents] rows`에 `$team`·`$team_now`, `[ui.sidebar.spaces] rows`에 `$team_now` 줄을 추가합니다. 토큰이 없는 행은 줄이 사라집니다.
- **메인 모드의 Herdr 상태:** 외부 도구가 의존하는 `team_state` 값은 우선순위대로 `needs-you`(사용자 결정 대기), `working`(메인 턴 진행 중), `waiting`(살아 있거나 시작 중인 구성원 또는 전달할 결과가 남음), `done`(메인이 쉬며 남은 작업과 결과가 없음)입니다. 메인 모드 pane은 `pane.report_metadata`에 출처 `pi-team`으로 이 값을 변경 즉시 보고합니다. 팀이 없거나 메인 모드가 꺼지거나 Pi가 종료·재로드되면 `null`로 지웁니다. 이 값은 사이드바의 `team_now`와 별개입니다.
- **widget**(팀이 있을 때만 한 줄, 제목은 24칸까지): `teams: 🎨 시안 정리 ▶ 4/5 ✉3 · 🐙 폴더블 검증 ✓ done (+120 -14)`
  - **구성원 현황판**(`member-widget.ts`): 이 세션 자신의 팀(메인 모드 팀 또는 팀장 세션의 worktree 팀)에 살아 있는 구성원이 있으면 위 요약 아래에 그립니다. pi-subagents의 async widget이 구성원마다 줄을 차지해 화면을 가렸던 것을 되풀이하지 않도록 높이는 구성원 수와 관계없이 **최대 2줄**이고, 터미널 높이가 30줄 미만(휴대폰 SSH 화면)이면 1줄입니다.
  - **grid:** 줄 앞에 개수를 두고, 이어서 폭이 같은 칸을 ` │ `(구분 기호색)로 나눕니다. 칸 경계는 두 줄이 같은 열에 놓입니다(두 번째 줄 앞은 개수 폭만큼 비웁니다). 열 수는 터미널 폭에서 정합니다. 폭이 60칸 미만이면 칸을 16칸까지 좁혀 열을 늘립니다. 그보다 넓으면 칸은 메인 팀에서 28~52칸, worktree 팀에서 28~44칸입니다. 칸이 모자라면 마지막 칸 끝에 `+N`을 붙입니다. 구성원이 한 줄에 다 들어가면 한 줄만 씁니다.
  - **메인 모드의 칸과 패널:** `⠙ reviewer · v0.10.0 코드 검토 · run 12s`처럼 상태 기호, 역할, 작업 라벨, 쉬운 영어 동사로 표시한 단계와 경과 시간을 보여 줍니다. 파일을 읽거나 고치는 도구는 `read foo.ts`, `edit bar.ts`처럼 경로에서 파일 이름만 보여 줍니다. 현황판에서는 라벨에 폭을 먼저 배정합니다. 공간이 모자라면 파일 이름을 통째로 빼고, 경과 시간과 단계 동사를 차례대로 뺀 뒤, 그래도 모자라면 라벨을 줄입니다. 같은 역할이 목록에 두 명 이상 보일 때만 `reviewer 1`, `reviewer 2`처럼 시작 시각 순으로 번호를 붙입니다. 시작 시각이 아직 기록되지 않은 실행은 실행을 만든 시각을 기준으로 삼습니다. `teams:` 줄에서 시험 진행 상황을 표시할 때도 시험 중인 구성원만 따로 세지 않고 팀 목록의 번호를 사용합니다. `reviewer-7`과 같은 구성원 키는 `/team board`의 Team 상세 화면에서 확인할 수 있습니다.
  - **공통 표시:** 기다리거나 쉬는 구성원은 `waiting` 또는 `idle`로 표시하며 경과 시간을 붙이지 않습니다. 시험을 돌리는 구성원은 `pytest 34s`처럼 러너 이름과 시험 경과 시간 하나를 보여 줍니다. 라벨에서 비밀 값을 가립니다. Worktree 팀의 현황판은 기존대로 키와 도구 이름을 보여 주며, 등록 전에는 키를 `scout-?`처럼 표시합니다.
  - **기호와 개수:** 같은 상태는 개수와 칸에서 같은 기호를 씁니다. 일하는 중(시작 중인 실행 포함)은 모든 칸과 개수가 같은 프레임의 점자 스피너(`⠙`), 기다리는 중(`waiting`)은 `◆`, 쉬는 중(`idle`)은 `○`입니다. 개수는 이 세 분류로 세고 0인 쪽은 생략합니다(`3 working · 1 waiting · 1 idle`). 개수 문구는 필요한 칸이 그대로 들어가면 전체 문구를 쓰고, 칸이 모자랄 때만 `3⠙ 1◆ 1○`처럼 칸의 기호로 줄입니다. 순서는 일하는 중, waiting, idle이고 각각 시작 순서입니다.
  - **색:** 패널과 같은 팔레트의 글자색만 씁니다. 주 정보(`#e8ecf4`: key, 일하는 중의 단계), 보조(`#9ca3b0`: 라벨, 경과 시간), 구분 기호(`#6b7280`: `│`, `·`). 배경색 블록은 쓰지 않고, 기본 글꼴에 없는 글자(`├`, `◌` 등)도 쓰지 않습니다.
  - **`teams:` 줄과 겹치지 않게:** 현황판이 보이는 동안 이 세션 팀의 개수·상태 표시(`⏳ waiting on 5`, `▶ working` 등)는 `teams:` 줄에서 뺍니다. 팀 아이콘·제목·preset, 보낸 메일 수(`✉`)와 결정 요청(`? needs you`)은 남습니다. 결정 요청이 있는 팀은 이 줄의 `? needs you`를 그대로 두고, 현황판이 숨겨졌을 때만 그 뒤에 개수를 덧붙입니다(`… ? needs you · 3 working · 1 waiting`). 결정 요청 링크 줄(`? needs you: <url>`)은 현황판 위에 한 줄로 따로 있으므로, 결정 요청이 있을 때 widget 전체는 최대 4줄입니다(`teams:` 1 + 링크 1 + 현황판 2). 시험 진행 줄이 `teams:` 줄 앞에 붙는 것은 같은 줄 안이라 줄 수를 늘리지 않습니다. 현황판이 보이지 않을 때(패널이 열려 있거나 살아 있는 구성원이 없을 때) 살아 있는 구성원이 있으면 같은 줄에 현황판과 같은 분류와 문구의 개수(`3 working · 1 waiting · 1 idle`, 0은 생략)를 쓰고, 구성원이 없으면 기존 상태 표시(메인 모드의 단계, `✓ done` 등)를 그대로 씁니다. 줄은 그릴 때마다 현황판이 보이는지 판단해 고르므로 패널을 열고 닫으면 바로 바뀝니다. 다른 팀의 요약은 바꾸지 않습니다.
  - 팀 패널이 화면에 그려지는 동안(켜져 있고 터미널이 패널을 숨길 만큼 작지 않을 때, `teamPanel().shown()`)에는 현황판을 그리지 않습니다. 살아 있는 구성원이 없으면 추가 줄이 없습니다. 새 타이머와 새 설정 키는 없습니다. 구성원이 살아 있는 동안 도는 기존 2초 갱신이 현황판도 갱신합니다. 다른 팀은 `teams:` 요약 줄만 그립니다. 위젯을 누르면 지금처럼 패널이 열리고 닫힙니다.
- **표시 범위(사용자 결정 2026-11-30):** 현재 저장소의 worktree 팀과 이 세션의 팀을 함께 표시합니다. 다른 세션의 메인 팀은 같은 Git 저장소에서 실행 중인 구성원이 있을 때만 표시합니다. 다른 메인 팀은 「다른 저장소」 개수에도 넣지 않습니다. Git 밖에서도 이 세션의 메인 팀은 표시합니다.
- **`/team board` overlay**(모든 모드에서 사용할 수 있으며, 열려 있는 동안 약 2초마다 갱신합니다):
  1. **Teams 화면:** 이름, preset, 상태(lead heartbeat로 판정, 10초 동안 없으면 `stale`), 목표, 저장소, worktree 경로, branch, 위치(Herdr workspace 또는 `external`), diff stat, 멤버 수, 메시지 수.
  2. **Team 화면:** 목표와 각 구성원의 역할, member key, 실제 모델(fallback이면 `(fallback)`), 상태, 현재 도구와 경로, 메시지 S/R, 토큰. 아래에 최근 메시지 5개를 보여 줍니다.
  3. **Messages 화면:** ledger를 스레드 단위로 보여 줍니다(`replyTo`로 묶음).
  4. **Summary 화면:** `summary.md`를 보여 줍니다.
   - 메인 팀에는 같은 카드와 구성원 표를 씁니다. 제목은 `main team · <세션 이름>`이며 세션 이름에는 Herdr pane 별칭을 쓰고, 별칭이 없거나 Herdr 밖이면 작업 폴더 이름을 씁니다. 브랜치는 제목 아래 줄에 따로 표시합니다. 자기 팀에는 `this session`이 붙습니다. 자기 메인 팀의 Messages 화면은 세션 항목에서 위임 내용과 보고를 읽고 그 아래에 우편 스레드를 표시합니다. 다른 메인 팀에는 우편 스레드만 표시합니다. 메시지에서 메인 팀장의 주소는 `main`으로 표시하며 여러 메인 팀을 구별해야 하면 짧은 팀 ID를 붙입니다. 메인 팀에는 요약이 없습니다. `s`로 다른 메인 팀의 팀장에게 보낼 수 있지만 자기 메인 팀에서는 답장 입력을 열지 않습니다.
- **키:** `↑↓`/`Enter`로 이동, `Tab`으로 화면 전환, `s`로 답장 쓰기, `Esc`로 닫기.
- **답장:** `s`를 누르면 보드 아래쪽에 입력란(pi-tui `Editor`, 포커스를 넘겨 IME 커서를 맞춤)이 열리고, 위쪽 화면은 그대로 남아 `PgUp`/`PgDn`으로 스크롤됩니다. 사용자가 결정할 사항을 보면서 답하기 위한 것입니다. `Enter`로 보내고 보드는 열린 채 결과를 한 줄로 알리며, `Esc`는 입력을 취소합니다. 팀장 세션에서 자기 팀에 쓴 답장은 사용자 메시지로 넣고(`sendUserMessage`, 실행 중이면 steer), 그 밖의 경우는 우편함으로 `lead@<team>`에 보냅니다.
- **팀 패널**(`/team panel [on|off|reset]`, `ctrl+shift+t`·`alt+t`, 메인과 팀장 모드):
  - 입력을 가져가지 않는(`nonCapturing`) overlay입니다. 기본 위치는 오른쪽 위 quota 패널(약 10줄) 아래인 11번째 줄이고 너비는 60입니다. 터미널이 좁거나(너비 100 미만) 낮으면(17줄 미만) 숨깁니다. 패널 바닥은 화면 아래 5줄(widget, 입력창, 상태줄) 위에서 멈추고, 공간이 부족하면 팀 목록을 줄여 그립니다.
  - 자기 팀에는 아래 순서로 표시합니다. 다른 팀은 머리줄, 목표, `+` 줄과 실행 중·종료한 인원수만 표시합니다.
    1. 머리줄: 상태 기호, 아이콘과 제목(굵게), 오른쪽 끝에 진행 요약(`2 working · 1 done`, 끝난 팀은 `done · +4 −0`, 팀장이 응답하지 않으면 `lead offline`). 팀장이 idle이어도 팀원이 작업 중이면 작업 중으로 표시합니다.
    2. 목표: 최대 두 줄로 줄바꿈합니다. 마크다운 기호와 제목 줄은 빼고, 목표에서 제목을 가져왔으면 그 문장은 반복하지 않습니다.
    3. `+` 줄: 메인 세션이 마지막으로 보낸 위임을 표시합니다. 발신 주소는 `main` 또는 `lead@<메인 팀 ID>`입니다.
    4. 팀원 목록(들여쓰기): 팀장과 실행 중인 팀원을 최대 5줄 보여 줍니다. 첫 줄에는 상태 기호, 이름, 현재 단계, 모델을 표시합니다(fallback이면 주황색). 두 번째 줄에는 작업 이름과 현재 단계의 경과 시간을 표시합니다. 실행 중인 팀원이 있으면 끝난 팀원은 `✓ 3 finished: …` 한 줄로 접습니다.
    5. `✉` 줄: `+` 줄에서 다루는 위임을 제외한 마지막 팀 메시지입니다. 우편의 본문과 제목에 포함된 토큰과 비밀번호 등은 패널과 보드에서 가립니다. 우편 원본은 바꾸지 않습니다.
  - 구성원 run은 팀 블록 안에서 보여 줍니다. 패널과 board는 run 폴더(`teams/<team>/runs/`)를 `runtime/runs-view.ts`의 `openRuns`로 직접 읽으며, 이때 런타임 백엔드는 싣지 않습니다(`board.ts` `status`). 아직 구성원 기록을 쓰지 않은 시작 중인 run은 `starting` 행으로, 오래 출력이 없는 도구는 현재 단계 뒤의 `quiet <경과 시간>`으로, 팀장이 아직 받지 않은 결과는 `⧗ N results on the way: <역할>` 한 줄로 보여 줍니다. 예전에는 팀 아래에 pi-subagents의 백그라운드 실행을 `⋮ subagents` 구역으로 따로 그리고, 패널이 보이는 동안 pi-subagents의 async widget을 숨겼습니다. 런타임을 바꾸면서 두 기능을 지웠습니다.
  - 작업 중인 것은 점자 스피너(`⠋⠙⠹…`)가 1초마다 돌아갑니다. 작업 중인 팀의 머리줄, `working` 상태의 팀장·팀원이 대상이며, 줄마다 시작 프레임을 달리해 함께 돌지 않게 합니다. 기다림(`◆`), idle(`○`), 끝남(`✓`)은 그대로 멈춰 있어서 작업 중인지 한눈에 구분됩니다. 패널은 1초마다 그릴 내용을 다시 계산하고 팀 파일은 지금처럼 2초마다 읽습니다. board는 정지 기호 `▶`를 그대로 씁니다.
  - 끝난 팀은 머리줄과 목표 한 줄만 보여 줍니다. 팀 사이는 테두리 안쪽의 가로선(`│ ──── │`)으로 나눕니다. 화면에 다 들어가지 않으면 남은 팀 수를 `+N more teams · /team board`로 안내합니다.
  - 글자는 대비 4.5:1 이상인 `#e8ecf4`(주 정보)와 `#9ca3b0`(보조 정보)만 쓰고, `#6b7280`은 구분 기호에만 씁니다. `├`, `┤`, `◌`, `↳`, `⇢`처럼 기본 글꼴에 없어 대체 글꼴로 그려지는 글자는 쓰지 않습니다. 실제로 `├`가 짧게 끊겨 그려지는 터미널이 있었습니다.
  - fullscreen 모드(pi 기본값)에서는 제목 줄을 마우스로 끌어 옮깁니다. 위로는 화면 맨 위까지, 아래로는 최소 높이 패널이 입력창 위에 들어가는 위치까지 옮길 수 있습니다. pi-tui는 offset을 더한 뒤 위치를 margin 안으로 다시 제한하므로, top margin은 1로 두고 기본 위치를 offset(10)으로 표현합니다. 위치는 오른쪽 위 기준 offset으로 `~/.pi/agent/teams/panel.json`(`v: 2`)에 저장하며, 이전 형식(top margin 11 기준)은 읽을 때 새 기준으로 옮깁니다. 2초마다 다시 읽는 데이터는 패널에 그려질 내용이 바뀔 때만 다시 그리기를 요청하며, 끄는 동안 제목이 파란색으로 바뀝니다. regular 모드에서는 터미널이 마우스를 처리하므로 옮길 수 없습니다. `/team panel reset`은 원래 위치로 되돌립니다.
  - quota 패널(`quota-panel.ts`)과 같은 titanium 팔레트와 틀(배경 `#151820`, 테두리 `#2a3038`, 굵은 금색 제목, 위아래 여백 줄)을 씁니다. pi 테마와 관계없이 같은 색으로 표시합니다.
  - `ctrl+shift+t`는 수정 키를 구분해 전달하는 터미널에서만 동작하므로 `alt+t`도 함께 등록합니다.
  - 켜져 있는 동안 2초마다 레지스트리를 다시 읽습니다. 팀장 모드에서는 자기 팀을 맨 위에 둡니다.
- **데이터 출처:**
  - `team.json`(정적 정보)
  - `lead.json`(팀장 heartbeat: pid, sessionId, state, 현재 활동, 실제 모델)
  - `members.json`(팀장이 2초마다 구성원 자기 등록 기록 `members/*.json`을 모아 쓴 snapshot, `index.ts` `snapshots`)
  - `runs/<runId>/`(구성원 run의 `spec.json`, `status.json`, `delivery.json`. 위 `openRuns`가 읽습니다)
  - `ledger.jsonl`

## 8. 결과 취합

- 팀장의 `team_report({summary, status})` 도구, 또는 팀장이 `/team done`을 실행하면 `summary.md`를 만듭니다. 내용은 다음과 같습니다.
  - 역할별 결과와 실제 모델
  - 메시지 스레드의 결론과 답장을 받지 못한 질문
  - diff stat
  - fallback·cooldown 이력
  - 충돌 후보
- 메인에서 조회하는 방법은 둘입니다.
  - 메인 모델: `team_status`
  - 사용자: `/team collect <team>`. 요약을 `nextTurn` 메시지로 넣으며, 이때 메인 모델은 실행되지 않습니다.

## 9. 트리거와 휴면(main)

- **팀이 없을 때 메인에 보이는 것:**
  - `/team` 명령
  - virtual model 목록
  - loader 도구 `team_enable` 하나가 보입니다. 사용자가 팀 생성·관리를 명시적으로 요청하거나 설정된 이름의 팀에 위임을 요청할 때만 호출합니다. 호출하면 `team_start`, `team_status`, `team_send`, `team_delegate`, `team_close`를 활성화합니다. 메인 모드는 켤 때 `team_close`를 함께 활성화하고, 팀 상태나 병합에 따라 도구 목록을 바꾸지 않습니다([캐시 규칙](DESIGN-member-runtime.md#517-토큰-예산)).
- **팀이 없을 때 하지 않는 것:** 파일 감시, polling, widget 표시.

### 별칭

- 전역 `~/.pi/agent/teams/aliases.json`과 프로젝트 `.pi/teams/aliases.json`에서 이름을 정합니다. 키가 같으면 프로젝트 항목이 전역 항목을 통째로 대체합니다. 파일이 없으면 빈 설정으로 처리합니다.
  ```json
  {
    "graphics": {
      "icon": "🎨",
      "preset": "mix",
      "names": ["그래픽", "그래픽 팀", "디자인"],
      "description": "UI 시안·이미지·시각 검토"
    }
  }
  ```
- 이름을 소문자로 바꾸고 공백과 끝의 `팀`·`team`을 제거합니다. 키, 별칭 이름, preset 이름 순으로 찾습니다. 별칭에 서로 겹치는 이름을 붙이거나 존재하지 않는 preset을 지정하면 설정 오류가 납니다. 필요하면 `base`로 시작 기준 ref를 지정합니다.
- 메인 세션에 「그래픽 팀에게 작업을 위임해 줘」라고 요청하거나 `/team delegate 그래픽 팀 -- <작업>`을 실행합니다. 같은 별칭을 기록한 미보관 팀 중 가장 최근 팀이 있으면 그 팀장의 inbox에 작업을 보냅니다. 팀장이 실행 중이 아니어도 메시지는 inbox에 남습니다. 팀이 없으면 해당 preset으로 시작합니다.
- `/team alias show`에서 preset과 현재 팀의 상태를 확인합니다. `/team start <별칭>`은 기존 팀을 재사용하지 않고 새 팀을 만듭니다. 별칭 키를 팀 ID로 사용하되 이미 쓰인 ID·아카이브·브랜치는 `-2`, `-3`을 붙여 피합니다. `--name`을 지정하면 그 값을 우선합니다.

## 10. 수용 기준

| # | 기준 |
|---|---|
| A1 | `/team preset show`가 역할별 체인과 인증, cooldown을 보여 줍니다. cooldown을 주입하면 다음 후보로 응답합니다(세션 기록의 provider/model로 확인). |
| A2 | Herdr 밖: `/team start mix --name t1 -- <목표>`가 worktree와 branch를 만들고 실행 명령을 안내합니다. 그 명령으로 띄운 팀장이 task와 reviewer를 위임하고, 둘 다 worktree 안에서 동작합니다. 메인 모델과 도구는 바뀌지 않습니다. |
| A3 | 팀원 task ↔ reviewer 사이에 질문과 답장이 오가고 `replied`로 기록됩니다. 다른 팀 팀원에게 보내면 거부됩니다. |
| A4 | 팀장 둘이 `lead@` 메시지를 주고받습니다. idle 팀장이 자동으로 턴을 시작합니다. |
| A5 | `/team board`가 두 팀, worktree, 구성원별 모델·상태·현재 도구, 메시지를 2초 안에 갱신해 보여 줍니다(Herdr 밖 overlay). |
| A6 | Herdr 안: `/team start`가 worktree workspace를 만들고 팀장을 실행합니다. `/team close`가 workspace와 worktree를 정리하고, 병합되지 않은 branch는 남깁니다. |
| A7 | image 역할이 `artifacts/`에 PNG를 만듭니다(OAuth). 실패하면 원인을 기록하고 역할을 비활성화합니다. vision 역할이 PNG를 읽고 설명합니다. |
| A8 | `team_enable`을 호출하기 전에는 메인 모델 도구 목록에 `team_start` 등이 없습니다. 메인 모드에서는 `team_close`를 기본으로 쓸 수 있습니다. |
