# pi-team 구성원 런타임 설계: pi-subagents 대체

- 상태: 초안(2026-12-08). Q1~Q5를 결정했습니다(11절). P0는 모두 확인했습니다(9절). 1단계(경계 정리)를 마쳤습니다.
- 개정(2026-12-08): 「세션이나 run마다 서버를 띄워 자원을 과하게 쓰지 않는다」는 요구에 맞춰, run마다 두던 host 프로세스와 유닉스 소켓을 없앴습니다(5.15, P0-8, P0-9).
- 개정(2026-12-08): 사용자 요청에 따라 4단계의 비교 기간을 두지 않고 pi-subagents 백엔드를 지웠습니다. 구성원은 이제 이 런타임으로만 돕니다(D4). 원격 기기 실행은 범위에서 뺐습니다(D5).
- 개정(2026-12-08): 구현이 계획과 다른 부분은 각 절에 「실제 구현」으로 적었습니다. 구성원 종료 신호, 제한 시간 계산, 결과 메시지 펜스를 고친 견고성 수정도 반영했습니다.
- 기준: pi 1.8.0, pi-team `main`(`63dc055`), pi-subagents 0.90.0
- 범위: 팀장과 메인 모드가 구성원을 실행하고 제어하는 부분입니다. preset, 라우팅, 우편, 결정 페이지, worktree 관리는 지금 구조를 그대로 씁니다.

## 1. 결론

- pi-team 저장소 안에 하위 프로젝트 `runtime/`을 두고, 구성원 실행을 직접 맡습니다. 구성원 하나는 **분리해서 띄운 `pi --mode json` 프로세스 하나**로만 돕니다. 상주 서버, run별 host, 소켓은 두지 않습니다. 제어는 run 폴더의 파일로, 상태 확인은 파일 읽기로 합니다.
- 모델이 쓰는 도구는 범용 `subagent` 대신 범위가 좁은 `member_*` 도구로 바꿉니다. 질문, 진행 보고, 결과는 모두 팀 우편 한 경로로 다닙니다.
- 언어는 TypeScript입니다. 런타임이 하는 일은 대부분 프로세스와 파일 입출력이고, 걸리는 시간은 LLM 응답과 pi 시작 시간이 차지합니다. Rust는 지금처럼 `tools/`의 일괄 분석 명령에만 씁니다.
- 전환은 단계적으로 합니다. 먼저 접점을 `runtime/` 인터페이스 뒤로 모으고, 같은 인터페이스에 자체 백엔드를 붙여 비교한 뒤 기본값을 바꿉니다.
- 전환이 끝나면 pi-team은 pi-subagents 없이 동작합니다. pi-subagents는 사용자가 일반 위임용으로 계속 설치해 둘 수 있습니다.

## 2. 지금 쓰는 범위

이 절과 3절의 「지금」은 설계를 시작할 때(위 기준 커밋)의 상태입니다. 지금 코드에는 이 접점이 남아 있지 않습니다.

pi-subagents 0.90.0은 JS 약 10만 2천 줄이고, 그중 실행 코드(`src/runs/`)가 5만 7천 줄입니다. pi-team이 실제로 쓰는 것은 아래뿐입니다.

| 영역 | 쓰는 것 | pi-team 쪽 위치 |
|---|---|---|
| 실행 | 이름 붙은 runtime agent의 단일 실행(foreground·background), 메인 모드의 병렬 실행 | `index.ts`, `main.ts` |
| 제어 | `resume`(run ID와 메시지), `status`, `children.list`, `steer`, `interrupt`, `stop` | 팀장·메인 모드 프롬프트, `lifecycle.ts` |
| agent 정의 | `pi-subagents:runtime-agent-register:v1`로 등록. 필드는 `model`, `tools`, `excludeTools`, `skills`, `skillPath`, `extensions: []`, `subagentOnlyExtensions`, `systemPrompt`, `inheritProjectContext`, `inheritGlobalContext` | `presets.ts` `roleAgent` |
| 자식 확장 | `registerRequiredChildExtensions`로 `child.ts`를 모든 자식에 주입 | `index.ts` |
| 자식→부모 | `contact_supervisor`(질문, `progress_update`), 부모의 `subagent_supervisor`, `bg_wait` | `child.ts`, `main.ts`, `handoff/work.ts` |
| 상태 | in-process RPC `status`(`asyncSnapshot`, `fleet`), 이벤트 `subagent:async-started`, `subagent:async-complete`, `task:subagent:lifecycle`, `subagent:jobs-changed`, `subagent:child-status`, `subagent:process-terminal`, `subagents:rpc:v1:ready` | `subagents.ts`, `index.ts`, `main.ts`, `handoff/work.ts` |
| 세션 기록 | `subagent` 도구 호출과 결과, `subagent-notify`, `subagent_supervisor_request`/`reply` 항목, 자식 세션 파일과 async run 폴더 | `participant.ts`, `main-board.ts`, `stats.ts`, `run-record.ts`, `stats-import.ts`, `step.ts`, `subagents.ts`, `lead-bash.ts` |
| 화면 | FleetView, `/subagents-fleet` inspector(README 안내). async widget은 패널이 보일 때 숨김 | `subagents.ts`, `panel.ts` |
| 환경 변수 | `PI_SUBAGENT_CHILD`, `PI_SUBAGENT_CACHE_RETENTION`, `PI_SUBAGENTS_TEMP_ROOT` | `cache.ts`, `lifecycle.ts`, `handoff/auto.ts`, `retro-hosts.ts`, `main-setup.ts` |

쓰지 않는 기능도 많습니다. 팀장 가드(`index.ts`)는 `chain`, `tasks`, `script`, `model`, `cwd`, `worktree`, `runner`, `profile`, `machine`, `gate`, `isolation`, `agentScope`, `extensions`를 모두 막습니다. 메인 모드도 workflow와 `model`을 막습니다. 팀장은 Herdr의 대화형 pi이고 구성원은 다시 위임하지 않으므로, 중첩 위임도 필요 없습니다.

접점은 테스트를 빼고 25개 파일, 테스트는 17개 파일입니다(`rg "'subagent'|subagents?:|contact_supervisor|subagentOnlyExtensions|PI_SUBAGENT|pi-subagents"`).

## 3. 지금 어긋나는 지점과 요구사항

| # | 어긋나는 지점 | 요구사항 |
|---|---|---|
| R1 | 남은 작업(실행 중, 미전달 결과, 미응답 질문)을 알려 주는 공개 API가 없어서 handoff가 추정합니다(`handoff/work.ts`, `handoff/subagent-status.ts`). | 런타임이 실행 목록과 전달 상태를 직접 갖고, 함수 하나로 남은 작업을 정확히 돌려줍니다. |
| R2 | 범용 `subagent` 도구의 옵션이 많아서 팀장 가드가 옵션 14개를 막고, `toolActivation: auto`가 도구를 숨겨 메인 모드가 다시 켭니다. | 모델에게는 pi-team에 필요한 인자만 받는 도구를 줍니다. 막을 옵션이 처음부터 없습니다. |
| R3 | async widget을 끌 방법이 없어 `ctx.ui.setWidget`을 감쌉니다. | 런타임에는 화면이 없고, pi-team 패널과 보드만 그립니다. |
| R4 | resume할 때 모델을 바꿀 수 없습니다. | 같은 세션 파일로 자식을 새로 띄우고, 필요하면 `--model`로 모델을 바꿉니다. |
| R5 | `contact_supervisor` 진행 보고가 부모에게 가지 않아 `child.ts`가 우편으로 다시 보냅니다. 질문과 우편이 두 경로로 갈라져 있습니다. | 질문, 진행 보고, 결과를 팀 우편 한 경로로 보냅니다. |
| R6 | 지시문 앞의 `Task: `, 재개 문구, `before_agent_start`에 정해지는 세션 이름을 걸러 내야 합니다. | 지시문과 라벨은 구조화된 기록으로 남기고, 자식은 시작할 때 환경 변수로 자기 정체를 압니다. |
| R7 | 비용과 압축 횟수를 알려면 세션 파일을 따로 읽어야 합니다. | 구성원 확장이 사용량과 문맥 크기를 `status.json`에 남깁니다. |
| R8 | `mcp:`는 부모가 연결한 서버만 찾아서 별도 확장을 만들었습니다. | 실행 명세에 정의 전체(확장, 스킬 경로, 환경 변수)를 담습니다. |
| R9 | `pi -p` 같은 headless 세션에서는 RPC가 `no_active_session`으로 실패합니다. | 런타임은 UI 유무와 상관없이 동작합니다. |
| R10 | 0.x라서 `0.90.x`로 고정했고, 업데이트마다 내부 구조 추정이 깨질 수 있습니다. | pi의 공개 인터페이스(CLI, JSON 모드, 확장 API)에만 기댑니다. |
| R11 | 역할별 동시 실행 수(`max`)를 pi-team이 기록을 세어 지킵니다. | 런타임이 실행 시점에 잠금 아래에서 지킵니다. |
| R12 | 구성원 대화를 보려면 pi-subagents inspector에 기대야 합니다. | 보드에서 구성원 대화를 보고, 지시를 보내고, 멈출 수 있게 합니다. |

## 4. 대안 비교

| 대안 | 내용 | 판단 |
|---|---|---|
| A. 그대로 쓰고 upstream에 기능 요청 | #3464 같은 PR을 계속 냅니다. | R1만 일부 풀립니다. 받아들여질지와 시점을 알 수 없고, R2~R12는 그대로 남습니다. |
| B. 포크 | pi-subagents를 저장소로 가져와 고칩니다. | 쓰지 않는 코드 9만 줄 이상을 계속 유지해야 하고, upstream을 따라가는 부담이 생깁니다. |
| C. 자체 런타임, in-process SDK | 자식을 `createAgentSession`으로 같은 프로세스에서 돌립니다. pi-subagents가 이 방식입니다. | 시작이 빠르지만 환경 변수, cwd, 확장 등록을 부모와 나눠 써서 격리 코드가 많이 필요합니다. 부모가 끝나면 자식도 끝나므로, 백그라운드 실행을 살리려면 결국 별도 프로세스가 필요합니다. |
| **D. 자체 런타임, 분리된 pi 자식 프로세스** | 공식 JSON 모드로 자식을 띄우고, 제어와 상태는 run 폴더의 파일로 주고받습니다. | **선택합니다.** 격리가 프로세스 단위로 끝나고, pi의 문서화된 인터페이스만 씁니다. 추가 프로세스는 일하는 구성원 수만큼만 생깁니다. 시작 비용은 구성원마다 0.5초 안팎이며 LLM 응답 시간에 비하면 작습니다. |

## 5. 구조

```mermaid
flowchart LR
  subgraph Owner[팀장 또는 메인 세션 pi 프로세스]
    T[member_* 도구] --> R[runtime/native/]
    R --> S[(teams/&lt;team&gt;/runs/&lt;runId&gt;/)]
    R --> D[결과 전달<br/>pi.sendMessage]
    P[패널·보드<br/>runtime/runs-view.ts] --> S
    H[handoff] --> R
  end
  R -- spawn detached<br/>stdin=brief.md --> C["pi --mode json<br/>-ne -e child.ts ..."]
  R -- control/*.json --> S
  C -- status.json, result.md --> S
  S -- control/*.json --> C
  C -- team_send / team_wait --> M[(팀 우편)]
```

### 5.1 실행 단위

- **run**: 구성원에게 맡긴 일 하나입니다. ID는 `r-<시각>-<난수>` 형태이고, 같은 ID로 세션 파일을 만듭니다.
- **자식**: `pi --mode json` 프로세스 하나입니다. 소유 세션의 런타임이 부모와 분리(`detached`, 새 프로세스 그룹)해 띄우고 `unref()`하므로, 부모 pi가 끝나거나 `/reload`해도 남습니다(P0-9).
  - stdin에는 `runs/<runId>/brief.md`를 연 파일을 넘깁니다. pi는 piped stdin을 첫 지시문으로 씁니다. 지시문이 인수에 드러나지 않고 길이 제한도 없습니다.
  - stdout은 버리고 stderr는 `stderr.log`에 바로 붙입니다(대화는 세션 파일에 있습니다). 중간에 출력을 옮기는 프로세스가 없습니다.
  - JSON 모드는 할 일이 모두 끝나면(`agent_settled` 뒤 대기열이 비면) 스스로 종료합니다. 일이 끝난 구성원이 메모리를 붙잡고 쉬는 일이 없습니다.
- **구성원 확장(`member.ts`)**: 자식 안에서 run을 관리합니다. `control/`의 명령 파일을 읽어 처리하고, `status.json`과 `result.md`를 쓰고, 멈춤 감지와 선택 제한 시간을 맡습니다(5.5, 5.9). 지금의 `child.ts`가 하던 일에 이 일을 더합니다.
  - 실제 구현: `member.ts`는 만들지 않았습니다. 구성원 확장은 그대로 `child.ts`(메인 모드는 `models.ts`)이고, `PI_TEAM_RUN_DIR`가 있으면 `runtime/native/member-run.ts`의 `memberRun`을 싣습니다(`child.ts` `nativeRun`). 이 문서에서 「`member.ts`」는 이 구성원 확장을 가리킵니다.
- **resume**: 같은 세션 파일로 자식을 새로 띄웁니다(`--session <파일>`, 새 지시문은 stdin). 대화 앞부분이 같으므로 캐시 보존 시간 안이면 프롬프트 캐시가 그대로 맞습니다(P0-3). 모델을 바꿀 때는 새 프로세스의 `--model`로 바꿉니다.
- **foreground**: 별도 경로를 두지 않습니다. background와 똑같이 띄우고, 도구 호출이 완료를 기다렸다가 결과를 도구 결과로 돌려줍니다. 도구 호출이 취소되면 run을 멈춥니다. 세션이 닫혀 끝난 호출은 run을 멈추지 않으며, 결과는 다음에 팀을 이끄는 세션이 메시지로 받습니다.

### 5.2 실행 명세(LaunchSpec)

```ts
interface LaunchSpec {
  version: 1;
  runId: string;
  team: string;                 // 팀 ID 또는 메인 팀 ID
  owner: string;                // 결과를 받을 주소(lead@<team>)
  role: string;
  preset: string;
  label: string;                // 화면과 기록에 쓰는 짧은 작업 이름
  brief: string;                // 자식에게 보내는 첫 메시지 원문. 접두어를 붙이지 않는다
  cwd: string;                  // 팀 worktree, 메인 모드는 위임한 폴더
  model: string;                // team/<preset>.<role>
  thinking?: string;
  systemPromptFile: string;
  tools?: string[];             // 허용 목록. 비우면 pi 기본값
  excludeTools?: string[];
  extensions: string[];         // 절대 경로. member.ts가 항상 첫 번째
  skills: string[];             // SKILL.md가 있는 폴더의 절대 경로
  contextFiles: boolean;        // AGENTS.md 상속. 기본 true
  projectTrust: 'approve' | 'deny';
  env: Record<string, string>;
  timeoutMs?: number;           // 지정한 run에만 있다. 기본값은 없다(5.9)
  output?: string;              // 결과를 추가로 쓸 파일
  resume?: { sessionFile: string; message: string; model?: string };
}
```

명세는 `runs/<runId>/spec.json`에 남습니다.

실제 구현: `spec.json`에는 `RunSpec`(`runtime/native/store.ts`)만 남습니다. 필드는 `v`, `runId`, `team`, `role`, `preset`, `label`, `cwd`, `ownerSession`, `background`, `timeoutMs?`, `resumedFrom?`, `sessionFile?`, `createdAt`입니다. 모델, 도구, 제외 도구, 확장, 스킬 폴더, 환경 변수는 `LaunchRequest`(`runtime/native/launch.ts`)의 `definition`과 `env`로 넘어와 자식 실행 인수와 환경 변수가 되고, 파일에는 남지 않습니다. 시스템 프롬프트는 `system.md`, 지시문은 `brief.md`에 따로 씁니다. 결과를 받을 주소(`owner`), `thinking`, `contextFiles`, `output`은 두지 않았습니다. 결과는 그 run이 끝날 때 팀을 이끄는 세션이 받습니다.

### 5.3 명세를 자식 실행 인수로 옮기는 규칙

| 지금의 agent 정의 | 새 자식 실행 |
|---|---|
| `model: team/<preset>.<role>` | `--model team/<preset>.<role>`. 가상 모델은 `member.ts`가 자식 안에서 등록합니다(P0-1 확인). |
| `systemPrompt`(pi-subagents 기본 `replace`) | `--system-prompt <runs/<runId>/system.md>` |
| `tools`, `excludeTools` | `--tools`, `--exclude-tools`. `--tools`는 허용 목록이므로 `member.ts`와 역할 확장이 등록하는 도구(`team_send`, `team_inbox`, `team_wait`, `skill_skip`, MCP 도구 등)를 명시적으로 더합니다. |
| `extensions: []`, `subagentOnlyExtensions`, 필수 자식 확장 | `-ne -e <member.ts> -e <역할 확장>...`. 사용자 전역 확장은 싣지 않습니다(지금과 같음). 실제 구현에서 첫 확장은 `child.ts`(메인 모드는 `models.ts`)이고, 역할 확장은 `roleAgent`의 `memberExtensions`에서 옵니다. |
| `skills`, `skillPath`, 호출별 `skill` | `-ns --skill <폴더>...`. 이름은 `skills.ts`의 카탈로그로 경로를 찾습니다. 호출별 추가 스킬은 역할 기본 스킬에 **더합니다**(지금은 대체). |
| `inheritProjectContext`, `inheritGlobalContext` | pi 기본값(context 파일 읽기)을 그대로 둡니다. 끄는 경우만 `-nc`. 실제 구현에는 끄는 경우가 없어 `-nc`를 넘기지 않습니다. |
| `PI_SUBAGENT_CHILD=1` | `PI_TEAM_MEMBER=1`, `PI_TEAM_ID`, `PI_TEAM_ROLE`, `PI_TEAM_RUN_ID`, 메인 모드는 `PI_TEAM_MAIN_KEY`. 실제 구현(`launch.ts` `childEnv`, `native-lead.ts`, `main.ts`): `PI_TEAM_MEMBER=1`과 함께 호환용 `PI_SUBAGENT_CHILD=1`도 넘기고, 구성원 여부는 두 이름을 모두 읽습니다(`runtime/config.ts` `isMemberProcess`). [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)는 `PI_SUBAGENT_CHILD=1`인 세션에서는 첫 검색 때 설정 질문을 표시하지 않습니다. 그 밖에 `PI_TEAM_RUN_DIR`, `PI_TEAM_RUN_ID`, 팀이면 `PI_TEAM_ID`, 메인 모드면 `PI_TEAM_MAIN_KEY`와 `PI_TEAM_MAIN_SCOPE`를 넘깁니다. `PI_TEAM_ROLE`은 넘기지 않으며, 부모 환경에서 물려받은 값도 지웁니다. 역할은 구성원 확장이 가상 모델 이름에서 읽습니다(`child.ts` `teamMember`). |
| `PI_SUBAGENT_CACHE_RETENTION` | 자식은 일반 pi이므로 `PI_CACHE_RETENTION=<구성원 보존 값>`을 직접 넘깁니다. 사용자 설정 이름은 호환을 위해 그대로 읽습니다. 실제 구현: 사용자 설정 이름은 `PI_TEAM_MEMBER_CACHE_RETENTION`이고 옛 이름 `PI_SUBAGENT_CACHE_RETENTION`도 읽습니다(`lifecycle.ts` `memberCacheRetention`). 자식에는 `PI_CACHE_RETENTION`과 `PI_TEAM_MEMBER_CACHE_RETENTION`을 같은 값으로 넘깁니다. |
| 세션 이름 | `--name "<role>: <label>"` |
| 세션 위치 | `--session-dir teams/<team>/sessions --session-id <runId>`. 팀을 닫으면 archive로 함께 옮겨집니다. |
| 프로젝트 신뢰 | 부모가 신뢰한 프로젝트면 `-a`, 아니면 `-na`(결정 Q3). 부모의 신뢰 상태를 읽을 수 없으면 `-na`. 실제 구현은 긴 이름 `--approve`, `--no-approve`를 넘깁니다. |

pi 실행 파일은 부모와 같은 버전을 씁니다. `process.execPath`가 node나 bun이면 `realpath(process.argv[1])`(pi CLI 스크립트)과 함께 쓰고, 단일 실행 파일로 설치된 pi이면 `execPath`만 씁니다(P0-5). 셸 런처를 거치지 않으므로, 런처가 하던 Herdr 환경 변수 정리는 런타임이 자식을 띄울 때 대신합니다. 구성원은 Herdr pane이 아니므로 `HERDR_*`를 넘기지 않습니다.

### 5.4 저장 구조

```text
~/.pi/agent/teams/<team>/
  runs/<runId>/
    spec.json        # 실행 명세(위 5.2)
    brief.md         # 첫 지시문. 자식의 stdin. 기준이 있으면 역할별 task 뒤에 고정 머리말과 기준이 붙음
    criteria.md      # 선택. 요청의 공통 기준 사본(0600). criteria나 criteriaFrom, 같은 세션의 재개에서만 생김
    system.md        # 역할 시스템 프롬프트. --system-prompt로 넘긴다
    status.json      # 상태, pid, 프로세스 정체, 시작 시각, 현재 단계, 통계. 주로 자식의 구성원 확장이 쓴다(아래 실제 구현)
    control/         # 소유 세션이 넣는 명령 파일(5.5)
    result.md        # 마지막 assistant 응답
    delivery.json    # 결과 전달 상태. 소유 세션의 런타임만 쓴다
    stderr.log       # 자식의 stderr
  sessions/          # 구성원 세션 파일
```

- `status.json`의 상태: `starting` → `running` → `done` | `failed` | `paused` | `timed_out` | `stopped` | `lost`
  - `paused`는 interrupt로 멈춘 run입니다. 끝난 run으로 세지만 resume할 수 있습니다.
  - `lost`는 자식이 최종 상태를 쓰지 못하고 사라진 경우입니다(강제 종료, 장애). pid와 프로세스 시작 시각, 부팅 ID로 판정합니다.
- 실제 구현: `status.json`을 자식만 쓰지는 않습니다(`store.ts` `RunStatus` 주석).
  - launcher(`launch.ts` `launch`)는 자식을 띄우기 전에 `starting`을 쓰고, 띄운 뒤 아직 `starting`이면 pid와 프로세스 정체(`identity`: 시작 시각과 부팅 ID)를 덧씁니다. 보고하기 전에 멈춘 구성원도 안전하게 끝낼 수 있게 하려는 것입니다. 자식을 띄우지 못하면 `failed`를 씁니다.
  - 상태를 읽는 쪽(`store.ts` `currentStatus`)은 프로세스가 없어진 살아 있는 상태를 처음 볼 때 `lost`를 씁니다. pid가 없는 `starting`은 30초 동안 기다립니다.
  - 소유 세션은 신호로 끝낸 run에 최종 기록이 없으면 `stopped`나 `timed_out`을 씁니다(`terminate.ts` `endRun`, 5.5, 5.9).
  - 새 필드 `waitedMs`와 `waitingSince`는 구성원이 `team_wait`에서 보낸 시간을 소유 세션에 알려, 자식이 제한 시간을 지키지 못할 때도 같은 방식으로 계산하게 합니다.
- 자식의 stdout(JSON 이벤트)은 파일로 남기지 않습니다. 읽는 코드가 없었고 스트리밍 조각까지 담겨 run 하나가 수 MB까지 커졌으며, 대화는 세션 파일에 같은 내용이 있습니다.
- 기존 `members/<role>-<n>.json`, `teams/stats/` 기록은 그대로 쓰고, run ID로 연결합니다.

### 5.5 제어 파일

소유 세션은 자식에게 소켓이나 stdin으로 말하지 않고, `runs/<runId>/control/<시각>-<순번>-<난수>.json` 파일을 만듭니다. 자식의 구성원 확장이 `fs.watch`로 폴더를 보고(1초 폴링으로 보완), 파일 이름을 `.done`으로 바꿔 한 번만 처리합니다.

| 명령 | 구성원 확장이 하는 일 |
|---|---|
| `steer {message}` | `pi.sendUserMessage(머리말 + '\n' + message, { deliverAs: 'steer' })`. 팀장이 보낸 지시에는 `[Team lead instruction]`, 구성원 보기 화면에서 사용자가 보낸 지시에는 `[User instruction]`을 붙입니다. |
| `follow_up {message}` | `pi.sendUserMessage('[Team lead instruction]\n' + message, { deliverAs: 'followUp' })` |
| `interrupt` | `ctx.abort()`. 지금 턴을 멈추고 자식이 종료하며, 상태는 `paused`입니다. `member_resume`이 세션 파일로 새 자식을 띄워 이어 갑니다. pi-subagents도 interrupt하면 자식 세션을 끝내고 run을 `paused`로 두며, `resume`이 저장된 세션 파일로 새 자식을 띄우므로 팀장이 보는 동작은 같습니다. |
| `stop` | `ctx.abort()` 뒤 `ctx.shutdown()`. 정해진 시간 안에 끝나지 않으면 소유 세션의 런타임이 프로세스 그룹에 SIGTERM을 보냅니다. 실제 구현(`tools.ts` `member_stop`, `terminate.ts`): 제어 파일을 넣고 10초 뒤 프로세스 그룹에 SIGTERM, 다시 5초 뒤에도 남아 있으면 SIGKILL을 보냅니다. 신호를 보내기 직전마다 pid의 시작 시각과 부팅 ID가 기록과 같은지 확인하고, 확인할 수 없으면 보내지 않습니다. 기준은 run 상태가 아니라 프로세스이므로, 최종 상태를 쓴 뒤 멈춘 프로세스도 신호를 받습니다. 프로세스가 사라졌는데 최종 기록이 없으면 소유 세션이 `stopped`를 씁니다. |

- 파일을 쓰는 쪽은 임시 이름으로 쓴 뒤 이름을 바꿔, 반쯤 쓴 파일을 읽지 않게 합니다.
- 자식이 이미 끝났으면 명령은 처리되지 않습니다. 런타임은 명령을 넣기 전에 pid를 확인하고, 끝난 run에는 `member_resume`을 안내합니다.
- JSON 모드에는 UI가 없으므로 확장 대화상자는 열리지 않습니다(`ctx.hasUI`가 거짓). 지금 구성원 확장에는 대화상자를 여는 코드가 없습니다.
- RPC 모드의 stdin을 FIFO로 이어 제어하는 방법은 쓰지 않습니다. Node가 FIFO stdin을 큰 입력에서 끝까지 읽지 않아 쓰는 쪽이 멈췄습니다(P0-8).

### 5.6 런타임 API(`runtime/index.ts`)

pi-team의 다른 코드는 이 파일만 가져다 씁니다(`runtime-boundary.test.ts`가 확인합니다). 처음 계획한 API는 아래와 같습니다.

```ts
interface MemberRuntime {
  launch(spec: LaunchInput, opts?: { signal?: AbortSignal }): Promise<RunHandle>;
  resume(runId: string, message: string, opts?: { model?: string; timeoutMs?: number }): Promise<RunHandle>;
  steer(runId: string, message: string): Promise<void>;
  followUp(runId: string, message: string): Promise<void>;
  interrupt(runId: string): Promise<void>;          // 지금 턴을 멈추고 resume할 수 있게 남김
  stop(runId: string, opts?: { graceMs?: number }): Promise<void>;
  wait(runIds: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<RunRecord[]>;
  list(filter?: { team?: string; owner?: string; live?: boolean }): RunRecord[];
  get(runId: string): RunRecord | undefined;
  blockers(owner: string): { activeRuns: number; undeliveredResults: number; openQuestions: number };
  on(event: 'changed', listener: (run: RunRecord) => void): () => void;
}
```

- `LaunchInput`은 역할, 지시문, 라벨, background 여부, 제한 시간, 추가 스킬, `output`만 받습니다. 나머지 명세는 preset과 팀 기록에서 런타임이 채웁니다.
- 1단계에서는 pi-subagents에 닿는 코드를 `runtime/pi-subagents/`로 모으고, `runtime/index.ts`가 그것을 내보냅니다. 이때 내보내는 것은 위 API가 아니라 지금 쓰는 이름, 등록, 이벤트, 상태 읽기입니다. 위 API는 2단계에서 자체 백엔드와 함께 들어오고, pi-subagents 백엔드는 4단계가 끝나면 지웁니다. 실제로는 2단계와 4단계를 거쳐 pi-subagents 백엔드를 지웠습니다(D4).
- 실제 구현: `MemberRuntime` 객체는 만들지 않았습니다.
  - `runtime/index.ts`는 설정과 이름(`config.ts`), 패널과 보드가 쓰는 `openRuns`(`runs-view.ts`), 백엔드의 타입만 내보내고, 백엔드는 `loadNativeRuntime()`(동적 `import`)으로만 싣습니다.
  - `runtime/native/index.ts`는 자유 함수를 내보냅니다: `memberRun`(자식 쪽), `runDelivery`(결과 전달, `wait`, `blockers`), `registerMemberTools`, `launch`, `sendControl`, `currentStatus`, `findRun`, `isLiveState`, `listRuns`, `runIds`.
  - resume은 `launch`에 `resume`을 넣어 부르고, steer·interrupt·stop은 `sendControl`로 제어 파일을 넣습니다. `changed` 이벤트는 없고, 화면은 run 폴더를 직접 읽습니다.
  - `blockers()`는 `runDelivery`가 돌려주는 객체에 있고 `{ activeRuns, undeliveredResults }`만 셉니다. 미응답 질문은 세지 않습니다.
  - `LaunchInput` 대신 팀장과 메인 모드가 `MemberToolDeps.prepare`(`native-lead.ts`)로 역할 정의, 작업 폴더, 환경 변수, 프로젝트 신뢰, 역할별 `max`를 채웁니다.

### 5.7 모델이 쓰는 도구

기존 `team_*` 도구와 이름이 겹치지 않게 `member_*`를 씁니다(`team_delegate`, `team_status`, `team_wait`는 이미 있습니다).

| 도구 | 인자 | 하는 일 |
|---|---|---|
| `member_run` | `role`, `task`, `label?`, `background?`(기본 true), `timeoutMinutes?`, `skills?`, `output?`, `worktree?`(메인 모드만) | 구성원 하나를 띄웁니다. background면 run ID를 바로 돌려주고, 아니면 끝날 때까지 기다려 결과를 돌려줍니다. 병렬 실행은 한 턴에 여러 번 부릅니다(결정 Q2: 묶음 호출 `tasks`는 두지 않음). `timeoutMinutes`는 팀장이 일부러 시간을 제한할 때만 줍니다. |
| `member_resume` | `run`, `message`, `timeoutMinutes?` | 같은 세션으로 이어서 맡깁니다. |
| `member_steer` | `run`, `message` | 실행 중인 구성원에게 지시를 끼워 넣습니다. |
| `member_stop` | `run`, `mode?`(`interrupt` 또는 `stop`) | 지금 턴만 멈추거나 run을 끝냅니다. |
| `member_status` | `run?` | 이 세션이 소유한 run 목록이나 하나의 상태, 단계, 비용을 돌려줍니다. |
| `member_wait` | `runs?`, `seconds?` | run이 끝나거나 우편이 올 때까지 기다립니다. `bg_wait`를 대신합니다. |

실제 구현(`runtime/native/tools.ts`): `member_run`에는 `output`이 없습니다. `member_resume`은 `background?`도 받고, `member_steer`는 `afterTurn?`을 받으면 `follow_up`으로 보냅니다. `member_wait`는 run이 끝나거나 시간이 다 될 때까지 기다리며(최대 120초), 우편이 와도 돌아오지 않습니다. 기다리는 동안 끝난 run(지정한 `runs`, 생략하면 호출 시점에 살아 있던 run)의 결과는 `resultMessage` 형식으로 도구 결과에 넣고 `inline`으로 기록하므로 메시지로 다시 오지 않습니다. 대기 중에는 그 run들의 메시지 전달을 붙잡아 두며, 시간이 다 됐거나 취소된 뒤에도 살아 있는 run은 붙잡기를 풀어 평소처럼 끝날 때 메시지로 받습니다. 대기 전에 이미 메시지로 대기열에 들어간 run은 본문을 되풀이하지 않고 "result already waiting as a message"라고만 적습니다. 대기 취소나 세션 종료 때는 이미 끝난 run도 `inline`으로 기록하지 않고 메시지 경로에 맡깁니다.

- 팀장과 메인 모드의 도구 허용 목록에서 `subagent`, `subagents_enable`, `subagent_supervisor`, `bg_wait`를 빼고 `member_*`를 넣습니다.
- 역할 검사, preset에 없는 역할 차단, image 역할 비활성 검사, 동시 실행 제한은 도구 안에서 합니다. 가드 코드(`index.ts` 290~330행, `main.ts` 565~640행)는 대부분 사라집니다.

메인 모드의 `member_run`은 `worktree`로 새 브랜치 이름을 받습니다. 기준은 명령을 실행한 checkout의 `HEAD`이고, 경로는 Git 공용 디렉터리로 찾은 주 checkout을 기준으로 `../worktrees/<repo>/members/<branch-slug>`에 둡니다. `members/`를 나눈 이유는 `/team start`의 실패 처리에서 `team-<id>` 경로를 비울 때 구성원 worktree를 건드리지 않게 하기 위해서입니다. 마지막 디렉터리는 `mkdir`로 예약하고, 충돌하면 번호를 붙입니다. 하위 폴더에서 호출했다면 새 checkout의 같은 하위 폴더를 작업 폴더로 쓰며, 저장소 안의 스킬과 확장 경로도 새 checkout 기준으로 바꿉니다. 새 checkout에 폴더나 필요한 파일이 없으면 실행하지 않습니다.

`member_run`은 선택 인자 `criteria`(요청의 공통 기준 문구)와 `criteriaFrom`(그 기준을 저장한 같은 팀·같은 세션의 run ID)을 받습니다. 두 인자 동시 지정, 빈 문자열, 형식이 틀린 ID, 다른 팀이나 다른 세션의 run, 기준이 없는 run은 worktree 생성과 run 폴더 생성 전에 거부합니다. `launch`는 spec보다 먼저 `criteria.md`를 쓰고 `RunSpec.criteriaRoot`(기준을 처음 저장한 run)를 기록합니다. `criteriaFrom`으로 시작한 run도 같은 문구의 사본과 같은 `criteriaRoot`를 갖습니다. `brief.md`는 `task`, 고정 머리말, 기준 순으로 쓰며 pi와 agy가 이 파일 하나를 지시문으로 받습니다. `label`은 기준이 붙기 전의 `task`로 만듭니다. 통계의 지시문 양식·파일 참조 판정은 기준이 붙기 전의 역할별 `task`만 읽으므로 기준의 `**Goal:**` 같은 제목은 양식으로 세지 않습니다(`brief-report.ts`의 `briefCheck`). 같은 작업인지 가리는 `qualityTaskId`는 기준을 포함한 전체 지시문의 해시이고, 파일 참조면 생략하므로 기준이 다른 작업은 합쳐지지 않습니다. 기준 자체는 파싱하지 않습니다. `member_resume`은 세션이 이미 기준을 갖고 있으므로 메시지에 덧붙이지 않고 기준을 바꾸지도 못합니다. 다만 agy가 이전 `agentSessionId`가 없어 이전 대화를 불러오지 못하고 새 세션으로 열 때만(`runtime/acp/member-run.ts`), 재개한 run 폴더에 저장된 `criteria.md`를 첫 실행과 같은 양식으로 새 작업 뒤에 붙입니다. 이전 run이나 다른 세션의 파일에서는 기준을 찾지 않습니다. 재개는 이전 run의 `ownerSession`이 현재 세션과 같을 때만 사본과 `criteriaRoot`를 새 run 폴더로 옮깁니다. 다른 세션의 기준을 재개로 새 run ID에 복제해 `criteriaFrom`을 우회할 수 없습니다.

`spec.json`은 worktree 경로, 브랜치, 주 checkout, 기준 커밋과 최초 run ID를 저장합니다. 재개는 같은 팀의 run만 지원하며, 실제 worktree를 검증한 뒤 재사용합니다. 폴더가 사라졌다면 Git의 오래된 등록을 정리한 뒤 남은 브랜치로 다시 추가합니다. 새 세션에서 별도 메인 팀을 만들면 이전 팀의 구성원을 재개할 수 없습니다. 초기 실행에 실패하면 경로와 브랜치가 모두 일치하는 worktree만 되돌립니다. checkout을 추가하기 전에 브랜치를 별도로 만듭니다. 이 호출에서 브랜치를 만들었고 끝이 기준 커밋과 같은 경우에만 되돌리기 중 브랜치를 지웁니다. 등록이 남아 있으면 먼저 제거합니다. 브랜치를 지울 수 없거나 Git이 시간 초과로 끊겼다면 브랜치가 남을 수 있음을 알립니다.

`/team worktrees`는 팀 폴더와 별도로 저장한 호스트 기록(`member-worktrees.json`)을 읽습니다. 기록과 실제 Git 등록이 일치하며 사용 중이 아닌 worktree를 명시적인 요청으로만 삭제합니다. 수정 파일과 추적되지 않은 파일이 있으면 삭제하지 않으며, 무시된 항목은 먼저 확인받습니다. 현재 checkout에 병합된 브랜치는 안전 삭제(`branch -d`)를 시도합니다. 미병합 브랜치를 강제로 삭제하려면 현재 `HEAD`에 없는 최근 커밋을 최대 20개 보여 주고 나머지 개수를 알린 뒤, 따로 확인받아야 합니다. Git 등록이 없는데 폴더만 남았다면 폴더의 경로를 알리고 건드리지 않습니다. 정리 시작 때 `removing`을 기록해 실행과 재개를 막고, 결과나 오류에 관계없이 끝날 때 표시를 지웁니다. 프로세스가 중간에 죽어 표시를 지우지 못했으면 10분이 지난 표시를 무시합니다. Git 명령은 호스트 잠금 밖에서 실행하며, 같은 프로세스의 작업은 저장소별로 순서를 맞춥니다.

### 5.8 결과, 질문, 진행 보고

- **결과**:
  1. 자식의 구성원 확장이 `result.md`와 최종 `status.json`을 쓰고 종료합니다. 소유 세션의 런타임은 팀의 `runs/` 폴더 감시로 이를 알고 `pi.sendMessage({ customType: 'pi-team-run-result', ... }, { triggerTurn: true, deliverAs: 'followUp' })`로 결과를 넣습니다. 내용은 5.17의 예산을 따릅니다. 마지막 응답 앞부분(최대 2,500자, 넘으면 `result.md` 경로와 함께 자름)과 상태·run ID·경로를 담은 한 줄(200자 이하)입니다. 지금 pi-subagents 알림은 한 건이 약 3,000자이고 그중 약 900자가 경로와 고정 안내문입니다.
     - 실제 구현(`delivery.ts` `resultMessage`, `fence.ts`): 메시지는 머리줄(`Member <역할> <상태>: <라벨>`), 빈 줄, 한 줄 데이터 알림(`resultNotice`), `----- begin result <난수 16자리 hex> -----`, 본문, `----- end result <같은 난수> -----`, 잘렸으면 `[cut]`, 빈 줄, run ID·상태·오류·`result.md` 경로를 담은 줄 순서입니다. 본문 상한은 `RESULT_TEXT_MAX` 2,100자이고, 알림과 펜스 줄이 약 190자를 더합니다. 구성원의 답은 다른 에이전트가 쓴 글이므로 펜스 안에 두며, 펜스 ID는 구성원이 미리 알 수 없는 난수입니다. 메시지 전체는 여전히 2,700자 이하이고 `native-runtime.test.ts`가 확인합니다.
     - 소유 세션은 팀 `runs/` 폴더를 `fs.watch`(하위 폴더 포함)와 3초 폴링으로 보고, 팀장 턴이 끝날 때도 다시 확인합니다. 팀장이 응답하는 중에는 결과를 보내지 않고, 팀장이 쉬면 다음 폴링(3초 안)에 보냅니다. pi는 Esc·abort·대기열 비우기 때 확장이 넣어 둔 followUp 메시지까지 지우므로, 대기열에 미리 넣어 두면 결과가 사라질 수 있기 때문입니다. 결과를 보낼 세션은 run이 끝날 때 팀을 이끄는 세션입니다.
  2. 그 항목이 세션에 실제로 들어간 것을 확인한 뒤에야 `delivery.json`을 `delivered`로 바꿉니다. 팀 우편에서 이미 쓰는 규칙과 같습니다.
     - 새 세션 인스턴스가 `session_start`(`reload`가 아닌 사유)에서 `queued`인데 세션에 항목이 없는 결과를 보면 한 번 다시 보냅니다. pi의 followUp 대기열은 `/reload`에서는 남지만 새 프로세스나 이어 받은 세션에서는 비어 있습니다.
  3. foreground run은 도구 결과로 돌려주므로 별도로 전달하지 않습니다(`inline`). `member_wait`가 기다리는 동안 끝나 그 도구 결과로 돌려준 run도 같습니다.
- **받는 쪽**: 결과는 세션 파일이 아니라 팀 주소(`lead@<team>`)로 보냅니다. 메인 모드 handoff는 새 세션이 메인 팀 ID를 넘겨받으므로, 전환 뒤에 끝난 run의 결과도 새 세션이 받습니다.
- **질문**(실제 구현은 이 목록 끝에 적었습니다):
  - `team_send`에 새 필드 `expectsReply`와 `kind`를 더합니다. 지금은 `to`, `body`, `subject`, `replyTo`, `refs`만 받습니다.
  - 구성원은 `team_send`에 `expectsReply: true`를 붙여 팀장에게 묻고, `team_wait`로 답을 기다립니다.
  - 제한 시간을 지정한 run이면, 답이 올 때까지는 그 시간을 세지 않습니다.
  - 미응답 질문은 `expectsReply` 우편 가운데 `replyTo`가 그 ID인 우편이 없는 것입니다.
  - 실제 구현: `expectsReply`는 두지 않았습니다. `team_send`의 `kind`가 `question` 또는 `progress`이고, 질문은 우편 기록에 `question: true`로 남습니다(`mailbox.ts`). 미응답 질문을 세는 코드는 없습니다. 제한 시간에서는 질문의 답을 기다리는 시간만이 아니라 `team_wait`에서 보낸 시간을 모두 뺍니다(5.9).
- **진행 보고**: `team_send`에 `kind: 'progress'`를 붙이면 팀장 턴을 시작하지 않고 쌓아 둡니다. `contact_supervisor`를 대신합니다.

### 5.9 제한 시간, 멈춤 감지, 동시 실행

**run 전체에 거는 기본 제한 시간은 두지 않습니다**(결정 Q1).

- **이유**:
  - 지금의 30분 제한은 멈춘 작업보다 정상적으로 길게 도는 작업을 더 자주 끊었습니다. 화면 시안 반복, Blender 다회차 작업이 커밋 전에 잘렸고, 보고 없이 끝난 구성원도 있었습니다.
  - 시간 제한이 막던 두 가지 위험은 다른 장치가 더 정확하게 막습니다.
    - 모델 응답이 멈춘 경우: pi의 `httpIdleTimeoutMs`(기본 5분)와 재시도가 막습니다.
    - 도구가 끝나지 않는 경우: pi의 `bash` 도구에는 기본 제한 시간이 없어서 `tail -f`나 포그라운드 서버가 언제까지나 기다릴 수 있습니다. 이 경우는 아래 멈춤 감지가 다룹니다. 도구가 멈춰 있는 동안에는 토큰도 쓰지 않습니다.
- **멈춤 감지**:
  - 도구 실행 중 출력과 이벤트가 10분 동안 없으면 run 상태(`status.json`의 `attention`)에 표시합니다. 감지는 자식 안의 구성원 확장이 하므로 소유 세션에 run별 타이머가 없습니다. 이 표시는 팀장 모델에 보내지 않고 `member_status`, 패널, 보드에만 보입니다(2026-12-08 개정). pi-subagents의 무출력 알림은 팀장 턴을 매번 새로 열었고, 두 팀을 집계해 보니 알림 22건이 팀장 턴 30번과 약 1.85달러를 썼는데 팀장은 거의 매번 「그대로 기다린다」고만 답했습니다.
  - 팀장은 알림을 보고 `member_steer`나 `member_stop`(interrupt 또는 stop)을 고릅니다.
  - 알림은 도구 호출 하나에 한 번, 300자 이하로 보냅니다(run ID, 도구 이름, 경과 시간, 마지막 출력 한 줄). 지금 pi-subagents 알림은 한 건이 약 1,100자이고 2주에 386건이었습니다. 실제 구현: 알림은 보내지 않고, 도구 호출 하나에 한 번 `status.json`의 `attention`(도구 이름, 마지막 출력 시각, 호출 ID)만 씁니다(`member-run.ts`). `member_status`는 이를 `<도구> quiet <경과 시간>`으로, 패널과 보드는 현재 단계 뒤에 `quiet <경과 시간>`을 붙여 보여 줍니다.
- **빠른 도구 제한**: `read`, `grep`, `find`, `ls`, `edit`, `write`는 호출 하나가 5분을 넘으면 구성원 확장이 그 호출을 오류로 끝냅니다. pi-subagents가 설정 없이 거는 제한과 같습니다. `bash`, 사용자 도구, MCP 도구, `team_wait`에는 걸지 않습니다. 실제 구현: 호출 하나만 오류로 끝내지 않고, run 전체를 `timed_out`으로 끝냅니다(`member-run.ts` `tick`, 15초마다 확인).
- **소유자 부재 정리**: 팀이 닫히면 그 팀의 run을 모두 멈춥니다. 팀장이 24시간 넘게 없고(지금 `staleTeams` 기준) run이 멈춤 상태이면, 그 run을 멈추고 `stopped`로 기록합니다. 실제 구현: 둘 다 만들지 않았습니다. `/team close`는 실행 중인 run이 있으면 닫기를 거부합니다(`lifecycle.ts` `liveNativeRuns`). 소유 세션이 없는 동안 멈춘 run을 자동으로 끝내는 코드는 없습니다.
- **선택 제한 시간**: 팀장이 `timeoutMinutes`를 주면 그 run에만 적용합니다. 시간이 다 되면 구성원 확장이 `abort` 뒤 종료하고 `timed_out`으로 기록합니다. 자식이 응답하지 않으면, 소유 세션의 런타임이 다음 확인 때 기한이 지난 것을 보고 프로세스 그룹을 끝냅니다. 작업 트리 변경은 그대로 남습니다. preset과 `main.json`에는 기본값을 두지 않습니다. 실제 구현(`terminate.ts` `overdue`, `endRun`): 소유 세션은 `timeoutMs`가 있는 run만 보고, 일한 시간이 `timeoutMs`보다 2분 더 지나면 프로세스 정체를 확인한 뒤 SIGTERM, SIGKILL 순서로 끝내고 `timed_out`과 `The run passed its N-minute limit without ending; its owner session ended the process.` 오류를 기록합니다. 일한 시간은 시작부터 지난 시간에서 `team_wait` 시간을 뺀 값이고, 아직 열려 있는 `team_wait`는 하나에 150초까지만 뺍니다.
  - 기한 5분 전(제한이 10분 미만이면 절반 시점)에 구성원 확장이 짧은 steer 한 번(「지금 도구를 마치고 변경을 정리해 보고하라」, 150자 이하)을 넣습니다. pi-subagents의 `checkpointBeforeDeadlineMs`와 같은 역할입니다.
  - 팀장의 질문 답을 기다리는 시간(`team_wait`로 `expectsReply` 답을 기다리는 동안)은 기한에 세지 않습니다. 실제 구현: `team_wait`에서 보낸 시간은 무엇을 기다렸든 모두 기한에 세지 않습니다(`member-run.ts` `WAIT_TOOLS`).
- **비용 폭주**: 구성원이 토큰을 쓰며 같은 일을 반복하는 경우는 시간보다 비용으로 재는 편이 맞습니다. 이번 범위에는 넣지 않고, 필요하면 역할별 비용 알림을 따로 설계합니다.
- **동시 실행**: 역할의 `max`는 `launch` 안에서 팀 잠금을 잡고 살아 있는 run을 세어 지킵니다. 실제 구현은 팀 잠금 대신 기기 공용 잠금(`teams/.runs.lock`) 아래에서 그 팀의 같은 역할 run을 셉니다. 기기 전체 상한은 5.15에서 다룹니다.

### 5.10 수명과 정리

| 상황 | 동작 |
|---|---|
| 팀장 `/reload` | 자식은 영향이 없습니다. 새 런타임 인스턴스는 run 폴더를 다시 읽기만 하면 되므로 다시 연결할 것이 없습니다. |
| 팀장 종료나 비정상 종료 | background run은 계속 돕니다. 팀장이 다시 열리면 미전달 결과를 전달합니다. |
| `/team close` | 그 팀의 살아 있는 run을 모두 `stop`한 뒤 닫습니다. 실제 구현: 실행 중인 run이 있으면 닫기를 거부합니다(`lifecycle.ts` `closeTeam`, `liveNativeRuns`). |
| 자식이 기록 없이 사라짐 | 다음 조회 때 pid, 프로세스 시작 시각, 부팅 ID로 확인하고 `lost`로 기록한 뒤 알립니다. 세션 파일이 남아 있으면 `member_resume`으로 이어 갈 수 있습니다. |
| 자식의 하위 프로세스 | `stop`은 자식의 프로세스 그룹 전체에 신호를 보냅니다. 구성원이 띄운 개발 서버가 남는 문제를 줄입니다. 실제 구현에서 신호는 자식이 유예 시간 안에 스스로 끝나지 않았을 때만 갑니다(5.5). |

### 5.11 화면

- **패널과 보드**: `runtime.list()`와 `changed` 이벤트로 그립니다. RPC 요청, 폴링, widget 감싸기가 필요 없습니다. 실제 구현: 패널과 보드는 화면을 새로 그릴 때 `runtime/runs-view.ts`의 `openRuns`로 run 폴더를 직접 읽고, 팀장이 아직 받지 않은 run만 보여 줍니다(`board.ts` `status`). 이때 백엔드는 싣지 않습니다.
- **구성원 상세**(보드):
  - `events.jsonl`과 세션 파일 끝부분으로 대화와 도구 실행을 보여 줍니다.
  - `s`는 `member_steer`, `x`는 `member_stop`과 같은 동작을 합니다. pi-subagents의 FleetView와 inspector를 대신합니다(R12).
  - 실제 구현: run별 상세 화면, `events.jsonl` 읽기, `s`·`x` 동작은 만들지 않았습니다. 보드의 `s`는 팀장에게 우편을 쓰는 키입니다. 구성원 행은 기존 구성원 기록(`members/*.json`)과 run 상태로 그립니다.
- **Herdr 상태 표시**: 지금처럼 `herdr-status.ts`가 맡습니다.

### 5.12 통계와 회고

- 구성원 확장은 `agent_settled`와 종료 때 세션 항목의 사용량과 `ctx.getContextUsage()`로 토큰, 비용, 문맥 사용량을 `status.json`에 남깁니다. `stats-import.ts`는 이 값을 먼저 쓰고, 없을 때만 지금처럼 세션 파일을 읽습니다.
  - 실제 구현: `status.json`의 `usage`는 `agent_settled` 때 토큰, 비용, 턴 수만 남기고, 이 값은 `member_status`가 보여 줍니다. `stats-import.ts`는 이 값을 읽지 않고, `status.json`의 `sessionFile`로 구성원 세션 파일을 찾아 읽습니다(`runtime/config.ts` `runSessionFile`).
- 지시문은 `spec.json`의 `brief`, `label` 원문을 읽습니다. 실제 구현에서 지시문은 `brief.md`에 있고, 화면은 `spec.json`의 `label`을 읽습니다(`participant.ts`). `Task: ` 접두어와 재개 문구를 걸러 내는 코드(`brief-report.ts`, `step.ts`)는 옛 기록을 읽을 때만 씁니다.

### 5.13 handoff

- `handoff/work.ts`의 추정 코드와 `handoff/subagent-status.ts`를 `runtime.blockers(owner)` 한 번 호출로 바꿉니다.
  - 실제 구현: 두 파일은 지금 없습니다. 팀장(`index.ts`의 handoff 상태)과 메인 모드(`main.ts` `nativeBusy`)는 결과 전달 객체의 `blockers()`로 살아 있는 run과 전달하지 않은 결과를 확인합니다. 미응답 질문은 보지 않습니다.
- background run은 세션을 바꿔도 살아 있고 결과도 팀 주소로 가므로, 세션 전환을 막아야 하는 경우는 「결과를 넣는 중」과 「팀장이 답해야 할 질문」으로 줄어듭니다.
- pi-subagents가 함께 설치돼 있다면, 그쪽 run은 pi-subagents 자체의 전환 확인이 다룹니다.

### 5.14 pi-subagents와 함께 설치될 때

- pi-team은 pi-subagents의 도구, 이벤트, 설정을 읽지도 바꾸지도 않습니다.
- 메인 모드는 `subagent` 도구를 강제로 켜지 않습니다. 사용자가 일반 위임에 쓰는 pi-subagents는 원래 설정대로 동작합니다.
- 팀장 스킬 목록(`skills.ts` `leadSkills`)에서 `pi-subagents`를 빼고, 대신 `member_*` 사용법을 팀장 프롬프트에 넣습니다.

### 5.15 자원 사용 원칙

요구사항: 세션이나 run마다 서버를 띄워 자원을 과하게 쓰지 않습니다.

| 항목 | 설계 |
|---|---|
| 상주 서버 | 두지 않습니다. 런타임은 팀장·메인 세션 안의 라이브러리이고, 소켓이나 포트를 열지 않습니다. |
| run별 추가 프로세스 | 일하는 구성원의 pi 자식 하나뿐입니다. 처음 설계의 host(빈 Node 약 38MB)를 없앴습니다. 구성원 pi 자식은 시작할 때 약 100~115MB입니다(macOS, `-ne`로 구성원 확장만 실음). |
| 일이 끝난 구성원 | JSON 모드가 스스로 종료합니다(P0-9). 이어서 맡길 때만 resume으로 새로 띄우고, 캐시 덕분에 대화를 다시 읽는 비용은 작습니다. |
| 소유 세션의 감시 | 세션마다 팀 `runs/` 폴더에 `fs.watch` 하나만 둡니다. 살아 있는 run이 없으면 감시를 풉니다. run별 타이머나 폴링은 없습니다. 멈춤 감지와 제한 시간은 자식 안에서 합니다. 실제 구현: 하위 폴더까지 보는 `fs.watch` 하나와 3초 폴링 하나를 두고, 살아 있는 run, 전달할 결과, 기다리는 호출이 모두 없으면 둘 다 풉니다(`delivery.ts`). 소유 세션도 기한을 2분 넘긴 run을 끝냅니다(5.9). |
| 구성원 안의 공유 서버 | 구성원은 공유 서버를 새로 만들지 않습니다. [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)를 함께 로드한 경우에도 제공 확장은 구성원에게 설정 질문을 표시하지 않습니다. 결정 서버는 지금처럼 기기에 하나만 두고 유휴 30초 뒤 끝납니다. 역할 MCP 서버(`mcp/client.ts`)는 첫 호출 때 띄우고 구성원과 함께, 또는 유휴 시간 뒤 끝납니다. |
| 확장 로드 | 구성원은 `-ne`로 사용자 전역 확장을 싣지 않고 구성원 확장과 역할 확장만 싣습니다. |
| 기기 전체 상한 | 역할별 `max`와 별도로, 한 기기에서 동시에 도는 구성원 수의 상한을 둡니다. 런타임은 기기 공용 잠금 아래에서 모든 팀의 살아 있는 run을 세고, 상한을 넘으면 실행을 거절하며 `member_wait`를 안내합니다. 기본값은 20이고 `main.json`의 `maxMembersPerHost`로 바꿉니다. 0은 상한 없음입니다(Q5). |
| 남은 프로세스 | `stop`과 `/team close`는 자식의 프로세스 그룹 전체를 끝내 구성원이 띄운 개발 서버까지 정리합니다. 소유자가 없는 멈춘 run은 5.9의 소유자 부재 정리가 끝냅니다. 실제 구현: `stop`만 프로세스 그룹을 끝내고, `/team close`는 실행 중인 run이 있으면 거부합니다. 소유자 부재 정리는 없습니다(5.9). |

### 5.16 지금 쓰는 기능과 대응(2026-12-08 점검)

최근 2주 세션 1,140개(관리자 기기 한 대)에서 pi-subagents 기능을 쓴 횟수와, 새 구조에서 대신하는 방법입니다. 개인 pi-subagents 사용도 섞여 있으므로 횟수는 규모만 봅니다.

| 기능 | 횟수 | 새 구조 |
|---|---|---|
| `subagent` launch | 482 | `member_run` |
| resume | 267 | `member_resume`(새 프로세스, 세션 절대 경로, P0-9) |
| steer | 125 | 제어 파일 `steer`(P0-9) |
| status, list | 82 | `member_status`(run 폴더 읽기) |
| interrupt | 5 | 제어 파일 `interrupt`. 자식이 끝나고 `paused`가 되며 resume으로 이어 갑니다. pi-subagents와 같습니다. |
| `bg_wait` | 12 | `member_wait` |
| `contact_supervisor` need_decision, `subagent_supervisor` reply·pending | 38, 30 | `team_send`(`expectsReply`) → 팀장 턴 시작, 팀장 `team_send`(`replyTo`) → 구성원 `team_wait`. 미응답 질문은 우편 기록으로 셉니다. 실제 구현은 `kind: 'question'`이고 미응답 질문은 세지 않습니다(5.8). |
| `contact_supervisor` progress_update | 45 | 예전에는 `child.ts`가 팀 우편(passive)으로 옮겨 보냈습니다. 지금은 그 중계를 지웠고, 구성원이 `team_send`(`kind: 'progress'`)를 바로 씁니다. |
| 결과 알림 `subagent-notify` | 678 | `pi-team-run-result`, 세션 항목 확인 뒤 delivered(5.8) |
| 병렬 묶음의 자식별 완료 알림 | 90 | run마다 결과가 따로 오므로 따로 둘 것이 없습니다. |
| `needs_attention` 알림 | 384 | 보내지 않습니다. 10분 무출력은 run 상태에만 표시합니다(5.9). |
| 압축 뒤 「알림을 처리하라」 재안내 | 12 | **빈틈 1**(아래) |
| 상태 RPC(fleet 수치) | - | `status.json` |
| 상태 RPC(세션 전환 차단) | - | 설치된 0.90에는 이 응답이 없어(PR #3464를 닫음) 지금은 늘 추정으로 돌아갑니다. `runtime.blockers()`가 정확한 값을 줍니다. 실제 구현은 결과 전달 객체의 `blockers()`입니다(5.13). |
| 빠른 내장 도구 5분 제한(`read`, `grep`, `find`, `ls`, `edit`, `write`) | - | **빈틈 3**(아래) |
| `intercom` | 0 | 두지 않습니다. 구성원끼리는 팀 우편을 씁니다. |

팀 사이와 팀 안의 우편(`team_send`, `team_inbox`, `team_wait`, `lead@<team>`, 메인 세션 주소, handoff 때의 받은편지함 이관)은 pi-subagents를 거치지 않습니다. 받는 세션이 자기 받은편지함 폴더를 감시하고(1초 폴링 보완), `pi.sendMessage`로 넣은 뒤 세션 항목을 확인해 delivered로 기록합니다. 구성원도 `child.ts`가 같은 코드를 실으므로, JSON 모드 자식에서도 그대로 동작합니다. `subagents:rpc:v1` 요청은 `pi.events` 위의 같은 프로세스 안 호출이라 다른 세션과 메시지를 주고받는 데 쓰이지 않았습니다.

**빈틈과 대응**

| # | 빈틈 | 대응 | 반영 위치 |
|---|---|---|---|
| 1 | 결과가 세션에 들어간 뒤 팀장이 압축하면 요약에서 결과가 흐려질 수 있습니다. pi-subagents는 압축 뒤 「알림을 처리하라」를 다시 보냅니다. | 압축이 끝나면, 압축으로 빠진 결과 항목 가운데 그 뒤 팀장의 응답이 없던 것만 골라 한 건에 한 줄(run ID, 상태, `result.md` 경로)로 다시 알립니다. 새 턴은 시작하지 않고 다음 턴에 붙입니다. | 2단계 `delivery.ts` |
| 2 | 구성원이 쉬는 순간 온 우편이 세션에 들어가기만 하고 읽히지 않은 채 프로세스가 끝날 수 있습니다. 지금 pi-subagents 구성원에도 있는 틈입니다. | 구성원 세션이 쉬고 있으면 우편을 받은편지함에 남겨 둡니다. 끝나기 직전(`agent_before_settle`)에 처리하지 않은 우편이 있으면 세션 항목으로 넣고 한 번 더 이어 갑니다. passive 우편만 있으면 이어 가지 않습니다. 끝내 남은 우편은 지금처럼 구성원 종료 때 `undelivered`로 기록됩니다. | **반영함**(`mailbox.ts`, 지금 백엔드에도 적용) |
| 3 | pi-subagents가 빠른 내장 도구에 거는 5분 제한이 없어집니다. | 같은 제한을 구성원 확장에 둡니다(5.9). 실제 구현은 그 호출이 아니라 run을 `timed_out`으로 끝냅니다. | 2단계 `member-run.ts` |
| 4 | 제한 시간을 준 run이 정리 없이 끊길 수 있습니다. | 기한 전 정리 steer 한 번(5.9) | 2단계 `member-run.ts` |
| 5 | interrupt 뒤 동작이 pi-subagents와 다르다고 보았습니다. | 다시 확인하니 pi-subagents도 자식 세션을 끝내고 `paused`로 두며 resume이 새 자식을 띄웁니다. 상태 이름을 `paused`로 맞추고, `member_steer`를 `paused` run에 부르면 resume을 쓰라고 안내합니다(5.5). | 2단계 `control.ts`, `tools.ts` |
| 6 | 기기 전체 상한이 없습니다. pi-subagents의 `globalConcurrencyLimit`(기본 20)은 run 하나 안의 자식 수 상한입니다. | 기기 전체 상한, 기본 20(5.15, Q5) | 2단계 `launch.ts` |

### 5.17 토큰 예산

새 런타임은 지금보다 토큰을 더 쓰지 않아야 합니다. 아래 값은 2026-12-08 pi-subagents 0.90에서 잰 기준이고, 2단계 완료 조건에 같은 측정을 넣습니다.

| 출처 | 지금(pi-subagents) | 새 런타임 규칙 |
|---|---|---|
| 팀장 도구 스키마 | `subagent` 3,442자, `bg_wait` 1,088자, `subagent_supervisor` 362자(설명과 매개변수, 합계 약 4,900자). 메인 모드는 `subagents_enable` 370자가 더해집니다. | `member_*` 여섯 개의 설명과 매개변수 합계를 2,500자 이하로 둡니다. 시험이 이 값을 넘으면 실패합니다. |
| 구성원 도구 스키마 | `contact_supervisor` 363자, `intercom` | 둘 다 없앱니다. 질문과 보고는 이미 있는 `team_send`를 씁니다. |
| 팀장 스킬 | `pi-subagents` 스킬(목록 항목과, 읽을 때 SKILL.md 9,188자) | 목록에서 뺍니다. `member_*` 안내는 팀장 프롬프트에 다섯 줄 이내로 넣습니다. |
| 결과 알림 | 한 건 약 3,000자(2주 678건) | 2,700자 이하(5.8). 고정 안내문을 넣지 않습니다. 실제 구현: 본문(최대 2,100자)을 한 줄 데이터 알림과 난수 펜스 줄로 감싸므로 고정 문구 약 190자가 들어갑니다. 합계는 2,700자 이하입니다. |
| 주의 알림 | 한 건 약 1,100자(2주 386건) | 0자. 모델에 보내지 않고 화면에만 표시합니다(5.9) |
| 압축 뒤 재안내 | 고정 문장 한 건과 새 턴 | 해당 결과만 한 줄씩, 새 턴 없이(5.16 #1) |
| 끝나기 직전 우편 | 없음(읽히지 않을 수 있음) | 처리하지 않은 우편이 있을 때만 한 턴 더. 놓친 우편을 다시 보내고 다시 맡기는 비용보다 작습니다. |
| 기한 전 정리 | `checkpointBeforeDeadlineMs` steer | 제한 시간을 준 run에만 150자 이하 한 번 |

캐시를 지키는 규칙도 함께 둡니다.

- **도구 목록을 세션 도중 바꾸지 않습니다.** 팀장은 시작할 때부터 `member_*`를 갖고, 메인 모드는 켜는 순간 한 번만 더합니다(지금과 같음). 도구 목록이 바뀌면 프롬프트 캐시를 처음부터 다시 씁니다.
- **agy를 쓸 수 있는지는 세션 동안 고정합니다.** 메인 모드에서 preset을 바꾸면, 현재 ACP 역할 이름 집합에 맞는 안내를 사용합니다. 새 실행과 재개 요청도 같은 세션의 브리지 응답을 사용합니다.
- **resume은 같은 시스템 프롬프트 파일, 같은 `--tools`, 같은 확장 목록으로 띄웁니다.** 그래야 세션 앞부분이 캐시에 그대로 맞습니다. 모델을 바꾸는 resume만 캐시를 새로 씁니다(지금과 같음).
- **구성원 캐시 보존은 지금처럼 5분입니다.** 사용자가 정한 `PI_SUBAGENT_CACHE_RETENTION` 값을 자식의 `PI_CACHE_RETENTION`으로 넘깁니다. 실제 구현에서 설정 이름은 `PI_TEAM_MEMBER_CACHE_RETENTION`이고, 옛 이름도 읽습니다(5.3).
- **`member_status`와 `member_wait`의 결과는 run 하나에 한 줄입니다.** 다만 `member_wait`가 대기 중 끝난 run의 결과를 돌려줄 때는 그 run의 한 줄 대신 `resultMessage`(본문 2,100자 상한)를 run당 한 번 넣습니다. 전체 기록은 화면에서만 읽고 모델에게 보내지 않습니다.
- **4단계 비교에 토큰을 넣습니다.** 같은 과제를 두 백엔드로 돌려 팀장과 구성원의 입력·캐시 읽기·캐시 쓰기·출력 토큰을 비교하고, 새 런타임이 더 많으면 기본값을 바꾸지 않습니다.

### 5.18 로드 범위와 메모리

새 런타임은 pi-subagents를 쓸 때보다 메모리를 더 쓰지 않아야 합니다. 아래 값은 2026-12-08 pi 1.8.0, pi-subagents 0.90.0에서 같은 과제(haiku 4.5, `sleep 25` 뒤 한 단어 응답)로 잰 RSS입니다.

| 측정 | pi-subagents | 새 런타임 |
|---|---|---|
| 구성원 하나(시작 직후 최고) | runner 약 188MB | `pi --mode json` 약 143MB |
| 구성원 하나(작업 중) | 약 150MB | 약 125MB |
| 세션 하나에 더해지는 양(유휴) | pi-subagents 로드 +48MB(pi만 113MB → 161MB) | 팀장 쪽 백엔드는 필요할 때만 로드(아래) |

pi-team 자체는 지금 세션마다 약 45MB를 더합니다(113MB → 158MB). 새 런타임 때문에 이 값이 늘면 안 됩니다.

**백엔드는 세션마다 생기지만, 서버가 아니라 세션 프로세스 안의 코드입니다.** pi-team이 실리는 세션마다 런타임 인스턴스가 하나씩 생기고, 각 인스턴스는 그 세션이 소유한 run만 다룹니다. 세션 사이의 조율(기기 전체 상한, 결과 전달, 우편)은 공유 파일과 잠금으로 합니다. 함께 쓰는 데몬은 없습니다.

**로드 범위**

| 세션 | 로드하는 코드 |
|---|---|
| 팀을 쓰지 않는 평범한 세션 | `runtime/index.ts`의 이름과 타입만. 백엔드 모듈은 `import`하지 않습니다. |
| 팀장 세션, 메인 모드를 켠 세션 | `runtime: "native"`일 때, 팀장이 되거나 메인 모드를 켜는 순간 `await import('./runtime/native/index.ts')`로 처음 로드합니다. 지금은 `runtime` 설정이 없으므로(D4) 조건 없이 이렇게 로드합니다. |
| 구성원 프로세스 | 자식 쪽 코드(`member-run.ts`, `control.ts`)만. 팀장 쪽 모듈은 로드하지 않습니다. 실제 구현: `child.ts`가 `loadNativeRuntime()`으로 `runtime/native/index.ts`를 싣고, 이 파일이 팀장 쪽 모듈도 함께 가져오므로 모듈은 로드됩니다. 구성원 프로세스에서 실행되는 것은 `memberRun`뿐입니다. |

**메모리 규칙**

- 팀장 쪽 인스턴스는 run 기록을 메모리에 쌓지 않습니다. 살아 있는 run과 최근 끝난 run의 요약(run 하나에 한 줄 크기)만 두고, 대화는 화면이 열릴 때 세션 파일 끝부분만 읽습니다.
- 자식의 stdout은 읽지 않고 버립니다(`ignore`). 실제 구현에서는 이벤트 기록을 파일에 남기지도 않으므로, 팀장 프로세스에 이벤트 스트림 버퍼가 생기지 않습니다.
- 세션마다 감시는 `runs/` 폴더의 `fs.watch` 하나이고, 살아 있는 run이 없으면 풉니다. 실제 구현에는 3초 폴링 하나가 더 있습니다(5.15).
- 구성원 자식은 `-ne`로 구성원 확장과 역할 확장만 싣고, pi-subagents를 싣지 않습니다(pi-subagents runner는 자식 안에 pi-subagents를 함께 싣습니다).
- 기기 전체 상한 20은 메모리 상한이기도 합니다. 구성원 하나가 작업 중 약 125MB이므로 20개면 약 2.5GB이고, 같은 수의 pi-subagents runner(약 150MB)보다 적습니다.

**확인 방법(2단계 완료 조건)**

- 평범한 세션의 유휴 RSS와 로드 시간이 2단계 전보다 늘지 않습니다(위 측정 방식, 세 번 평균).
- 같은 과제의 구성원 RSS(최고, 작업 중)가 pi-subagents runner보다 크지 않습니다.
- 팀장 쪽 런타임을 로드한 세션의 유휴 RSS 증가는 10MB 이하로 둡니다.

**2단계 구현의 측정 결과(2026-12-08, 관리자 기기 한 대, pi 1.8.0, pi-subagents 0.90.0)**

같은 격리 팀(preset `claude`, 역할 `scout`, haiku)에 같은 과제(파일 하나를 읽고 한 단어로 답하기)를 주고, 0.5초 간격으로 RSS를 쟀습니다. 양쪽 모두 구성원 확장 `child.ts`와 역할 확장을 싣습니다.

| 측정 | pi-subagents | 새 런타임 | 결과 |
|---|---|---|---|
| 구성원 최고 RSS(세 번) | runner 205~208MB | `pi --mode json` 179~187MB | 약 20MB 적음 |
| 평범한 세션 유휴 RSS | 기준 브랜치 약 159MB | 이 브랜치 약 159MB(`runtime: "native"`여도 같음) | 같음 |
| 평범한 세션 로드 시간(열 번 평균) | 기준 브랜치 0.658초 | 이 브랜치 0.659초 | 같음 |
| 팀장 쪽 백엔드를 로드할 때 늘어나는 RSS | — | 0.1~0.16MB | 한도 10MB 안 |

평범한 세션이 백엔드를 싣지 않는다는 점은 `runtime-boundary.test.ts`가 지킵니다. `runtime/index.ts`, `runtime/config.ts`, `runtime/runs-view.ts`는 native 모듈을 정적으로 import하지 않고(pi-subagents 백엔드는 지금 없습니다), 어떤 소스도 `native-lead.ts`를 정적으로 import하지 않습니다.

## 6. 하위 프로젝트 구성

```text
runtime/
  README.md                 # 범위, 공개 API, 저장 구조, 프로토콜
  index.ts                  # MemberRuntime. pi-team이 가져다 쓰는 유일한 파일
  spec.ts                   # preset 역할 → LaunchSpec → 자식 실행 인수와 환경 변수
  launch.ts                 # 자식 실행(실행 파일 찾기, 환경 변수 정리, 분리), 기기 전체 상한
  control.ts                # 제어 파일 쓰기(소유 세션 쪽)와 처리(자식 쪽)
  member-run.ts             # 자식 안의 run 관리: status.json, result.md, 멈춤 감지, 제한 시간
  store.ts                  # run 폴더 기록, 잠금, 폴더 감시, lost 판정
  delivery.ts               # 결과 전달과 전달 확인
  tools.ts                  # member_* 도구
  pi-subagents/             # 1~3단계 동안만 둠(names, agents, runs, blockers)
  *.test.ts
```

실제 구현은 다음과 같습니다. `spec.ts`, `member.ts`, `members-view.ts`는 만들지 않았고, `runtime/pi-subagents/`는 4단계에서 지웠습니다.

```text
runtime/
  README.md
  index.ts                  # 밖에서 가져다 쓰는 유일한 파일: config.ts, openRuns, 백엔드 타입, loadNativeRuntime()
  config.ts                 # 환경 변수 이름, maxMembersPerHost, run 세션 파일 찾기
  runs-view.ts              # 패널과 보드가 백엔드 없이 run 폴더를 읽는 openRuns
  native/
    index.ts                # 백엔드의 자유 함수 묶음(5.6)
    launch.ts               # 자식 실행, 기기 전체 상한, 역할별 max
    control.ts              # 제어 파일 쓰기와 처리
    member-run.ts           # 자식 안의 run 관리
    store.ts                # run 폴더 기록, lost 판정, 기기 공용 잠금
    delivery.ts             # 결과 전달과 전달 확인, blockers()
    terminate.ts            # 소유 세션의 SIGTERM·SIGKILL과 기한 초과 판정
    tools.ts                # member_* 도구
    fixtures/fake-pi.mjs    # 시험용 가짜 pi
```

역할 정의를 실행 요청으로 바꾸는 일(계획의 `spec.ts`)은 `runtime/` 밖의 `native-lead.ts`가 맡고, 구성원 진입점은 `child.ts`입니다. 시험은 저장소 최상위의 `native-runtime.test.ts`, `runtime-boundary.test.ts`에 있습니다.

- `runtime/`은 pi-team 코드(`registry.ts`, `mailbox.ts` 등)를 가져다 쓰지 않습니다. 우편과 팀 기록은 인터페이스로 넘겨받습니다. 나중에 별도 패키지로 나눌 수 있게 하려는 것입니다.
  - 실제 구현: `runtime/`은 `registry.ts`의 파일·잠금·프로세스 정체 함수를 가져다 씁니다(`config.ts`, `runs-view.ts`, `native/` 아래 `store.ts`, `launch.ts`, `control.ts`, `member-run.ts`, `delivery.ts`, `terminate.ts`, `tools.ts`). `delivery.ts`는 `fence.ts`도 가져다 씁니다. `mailbox.ts`는 가져다 쓰지 않습니다. 이렇게 한 이유를 적은 주석이나 커밋은 찾지 못했습니다.
- 규모는 기능 목록만 보고 잡으면 테스트를 빼고 3천~4천 줄로 추정합니다. 실측한 값은 아닙니다. 실제 구현은 시험을 빼고 `runtime/` 아래 `.ts` 파일이 922줄이고, `runtime/` 밖의 `native-lead.ts`가 107줄입니다.

## 7. 파일별 변경

| 파일 | 변경 |
|---|---|
| `index.ts` | runtime agent·필수 자식 확장 등록, `subagent` 가드, 상태 RPC 호출을 지우고 `member_*` 도구 등록과 `runtime` 사용으로 바꿉니다. |
| `main.ts` | `delegationTools`, 위임 가드, 실행 예약 계산, `subagent:async-complete` 처리를 `runtime`으로 옮깁니다. |
| `presets.ts` | `roleAgent`가 agent 정의 대신 `LaunchSpec` 재료(시스템 프롬프트, 도구, 확장, 스킬 경로)를 돌려줍니다. 역할에는 기본 제한 시간 필드를 두지 않습니다. |
| `child.ts` | `member.ts`로 진입점을 바꿉니다. `contact_supervisor` 중계를 지우고, `PI_TEAM_MEMBER`와 run ID로 정체를 정합니다. 실제 구현: 진입점은 `child.ts` 그대로이고 `contact_supervisor` 중계는 지웠습니다. 역할은 가상 모델 이름으로 정하고, `PI_TEAM_RUN_DIR`가 있으면 `memberRun`을 싣습니다. |
| `subagents.ts` | 패널용 RPC 읽기, widget 감싸기, async run 폴더 읽기를 지우고 `runtime.list()`를 씁니다. 파일 이름을 `members-view.ts`로 바꿉니다. 실제 구현: `subagents.ts`와 `members-view.ts`는 지금 없습니다. 패널과 보드는 `runtime/runs-view.ts`의 `openRuns`를 씁니다(5.11). |
| `participant.ts`, `step.ts`, `main-board.ts`, `stats.ts`, `run-record.ts` | `subagent` 도구 기록 대신 `member_*` 기록과 `spec.json`을 읽습니다. 옛 형식 읽기는 남깁니다. |
| `handoff/work.ts`, `handoff/subagent-status.ts`, `handoff/auto.ts` | `runtime.blockers()`로 바꾸고 추정 코드를 지웁니다. 실제 구현: 앞의 두 파일은 지금 없고, `index.ts`와 `main.ts`가 `blockers()`를 부릅니다(5.13). `handoff/auto.ts`는 `isMemberProcess`로 구성원 프로세스를 거릅니다. |
| `lifecycle.ts` | 팀장 지침의 resume 안내를 `member_resume`으로 바꾸고, 팀장 실행 명령의 `PI_SUBAGENT_CACHE_RETENTION`을 정리합니다. `/team close`가 run을 멈춥니다. 실제 구현: `/team close`는 실행 중인 run이 있으면 거부합니다(5.10). |
| `cache.ts`, `main-setup.ts` | 구성원 캐시 보존 값을 자식의 `PI_CACHE_RETENTION`으로 넘깁니다. 옛 변수 이름도 읽습니다. |
| `skills.ts`, `skill-gate.ts` | 팀장 스킬과 열린 도구 목록에서 pi-subagents 항목을 빼고 `member_*`를 넣습니다. |
| `lead-bash.ts` | 산출물 경로 판정에 `teams/<team>/runs/`를 더합니다. |
| `panel.ts`, `board.ts`, `frame.ts` | 구성원 상세, `s`/`x` 동작, 도구 이름 표시를 추가합니다. 실제 구현: 구성원 상세와 `s`/`x` 동작은 만들지 않았습니다(5.11). |
| `retro-hosts.ts` | `PI_SUBAGENT_CHILD` 검사를 `PI_TEAM_MEMBER`로 바꿉니다. 실제 구현: 원격 명령 앞에서 `PI_SUBAGENT_CHILD`(`runtime/config.ts`의 `MEMBER_ENV`)를 지웁니다. |
| 임베딩 검색 | `team_skills`는 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)의 API를 사용합니다. 제공 확장이 없으면 단어 검색으로 돌아갑니다. 구성원에게는 계속 `PI_SUBAGENT_CHILD=1`을 넘깁니다. 제공 확장은 이 값으로 구성원 세션에서 설정 질문을 건너뜁니다. |
| `mcp/client.ts`, `handoff/manual.ts` | 주석만 고칩니다. |
| `README.md`, `docs/*` | 설치 요구사항에서 pi-subagents를 빼고, 구성원 보기 안내를 바꿉니다. |

## 8. 단계 계획

| 단계 | 내용 | 완료 조건 |
|---|---|---|
| 0. P0 확인 | 아래 9절의 남은 항목을 격리 환경에서 확인합니다. | 모든 항목이 통과하거나 대안이 정해짐 |
| 1. 경계 정리(완료) | `runtime/index.ts` 인터페이스와 pi-subagents 백엔드를 만들고, 25개 파일의 접점을 그 뒤로 옮깁니다. 동작은 바꾸지 않습니다. | 기존 테스트와 격리 RPC 시나리오가 그대로 통과. `runtime/` 밖에서 pi-subagents 이름을 찾으면 옛 기록 읽기만 남음 |
| 2. 자체 백엔드 | `launch.ts`, `control.ts`, `member-run.ts`, `store.ts`, `delivery.ts`, `member_*` 도구를 만듭니다. `main.json`의 `runtime: "native"`일 때만 씁니다. | 실행, resume(모델 교체 포함), steer, interrupt, stop, wait, 선택 제한 시간, 멈춤 알림, 소유자 부재 정리, lost 판정, `/reload` 뒤 다시 읽기, 결과 전달 확인, 기기 전체 상한, 일이 끝난 자식의 종료를 격리 시험으로 통과. 5.17의 크기 예산(도구 스키마, 알림, 결과)을 시험으로 확인. 5.18의 로드 범위와 메모리 조건을 측정으로 확인 |
| 3. 화면과 기록 | 패널, 보드 구성원 상세, 통계와 회고를 새 기록으로 바꿉니다. | 가짜 팀과 실제 run으로 화면 폭과 동작 확인. 옛 팀 기록도 읽힘 |
| 4. 전환(완료) | pi-subagents 백엔드를 지우고 이 런타임만 씁니다. 짧은 과제의 비교(5.18)로 토큰과 메모리가 늘지 않음을 확인했고, 사용자 요청에 따라 비교 기간을 두지 않았습니다(D4). | README와 `docs/`의 설치 안내에서 pi-subagents를 언급하지 않음(결정 Q4) |
| 5. 확장(선택) | pi-team 번들로 로드 시간 줄이기 | 별도 설계와 승인 |

1단계는 동작을 바꾸지 않으므로, 2단계를 미루더라도 그 자체로 접점 정리 효과가 있습니다.

## 9. P0 검증

| # | 질문 | 결과 |
|---|---|---|
| P0-1 | `-ne -e <확장>`으로 실은 확장이 등록한 가상 모델을 `--model team/<x>.<y>`로 RPC 모드에서 고를 수 있는가 | **예**(macOS, pi 1.8.0). `get_state`가 `team/probe.task`를 돌려줬고, 자식은 환경 변수를 받았습니다. 실행부터 응답 뒤 종료까지 0.48초였습니다. |
| P0-2 | 분리된 host가 부모 종료 뒤에도 살아 있고, 소켓으로 자식에게 RPC 명령을 넘길 수 있는가 | **예**(macOS와 Linux). 다만 개정 설계는 host를 쓰지 않습니다(P0-9). |
| P0-3 | `--session <파일>`로 다시 열고 `set_model`로 모델을 바꾼 뒤 이어 갈 수 있는가. 캐시 보존 시간 안이면 캐시가 맞는가 | **예**(macOS). 다시 연 세션이 이전 대화를 기억했고, 다시 연 첫 요청에서 캐시 읽기가 14,491토큰이었습니다. `set_model`로 haiku 4.5에서 haiku 5.5로 바꾼 뒤에도 앞 대화를 이어 답했습니다. `--session-id`로 새 세션을 만들면 stderr에 「No project session found」 경고가 나오지만 동작에는 문제가 없습니다. |
| P0-4 | `--tools` 허용 목록과 `-ne -e` 확장 도구, MCP 도구가 함께 동작하는가 | **예**(확장 도구). 허용 목록에 이름을 적은 확장 도구만 켜집니다(`read,skill_skip,probe_tool` → 셋 다 켜짐, `read` → read만). 그래서 허용 목록에 `member.ts`와 역할 확장의 도구 이름을 반드시 더해야 합니다. pi 내장 MCP는 쓰지 않으므로(팀원 MCP는 확장 도구로 등록) 따로 확인하지 않았습니다. |
| P0-5 | 부모 pi의 실행 방식마다 같은 pi로 자식을 띄울 수 있는가 | **예**(관리 설치). `pi` 명령은 셸 런처이고, 확장 안의 `process.execPath`는 node, `process.argv[1]`은 설치 버전의 pi CLI입니다. 자식은 `[execPath, realpath(argv[1])]`로 띄워 같은 버전을 씁니다. 런처가 하는 Herdr 환경 변수 정리(`herdr-guard.sh`)는 런타임이 자식을 띄울 때 대신해 `HERDR_*`를 지웁니다. `execPath`가 node나 bun이 아니면(단일 실행 파일) `execPath`만 씁니다. |
| P0-6 | 프로젝트 신뢰를 부모와 같게 넘길 수 있는가 | **예**. 확장 context에 `ctx.isProjectTrusted()`가 있습니다. 참이면 `-a`, 아니면 `-na`를 넘깁니다. |
| P0-7 | 구성원 확장의 로드 시간 | `-ne -e models.ts`는 확장 없이 실행할 때보다 약 0.33초 더 걸립니다(0.54초 대 0.21초, 첫 실행은 1.4초). 번들은 5단계에서 다룹니다. |
| P0-8 | host 없이 RPC 자식의 stdin을 FIFO로 두고 여러 세션이 명령을 쓸 수 있는가 | **아니요**(macOS). 작은 명령은 동작했지만, 한 번에 수십 KB를 쓰면 자식이 더 읽지 않아 쓰는 쪽이 멈췄습니다. pi 대신 단순한 Node 읽기 프로그램과 `cat`으로 써도 같았으므로 Node의 FIFO stdin 처리 문제입니다. 쓰지 않습니다. |
| P0-9 | host 없이 `pi --mode json` 자식을 분리해 띄우고, 파일로 제어하고, 일이 끝나면 스스로 끝나는가 | **예**(macOS, haiku 4.5). 실행기는 자식을 띄우고 바로 끝났습니다. stdin으로 넘긴 `brief.md`가 첫 지시문이 되었고, 실행 중 `control/001.json`에 넣은 steer를 구성원 확장이 `sendUserMessage`로 넣어 답에 반영됐습니다. `agent_settled` 직후 `session_shutdown`이 오고 프로세스가 스스로 끝났으며, 세션 파일이 `--session-dir`에 남았습니다. 같은 방식으로 `--session <세션 파일>`과 새 `brief.md`로 다시 띄우면 앞 대화를 이어 답했습니다. 자식의 작업 폴더가 run 폴더와 다르므로 세션 경로는 반드시 절대 경로로 넘깁니다(상대 경로를 넘기자 자식 작업 폴더 기준으로 새 세션이 생겼습니다). |

## 10. 위험

- **잃는 기능**: 1~3단계 동안에는 pi-subagents의 FleetView, inspector, Herdr `H` 대시보드를 쓸 수 있지만, 4단계 뒤 팀 구성원에는 쓸 수 없습니다. 3단계의 보드 구성원 상세가 대신합니다. 실제 구현에는 구성원 상세가 아직 없고, 패널·보드의 구성원 행, `member_status`, run 폴더의 `result.md`와 세션 파일로 확인합니다.
- **결과 전달**: 결과를 넣는 동안 팀장 세션이 바뀌거나 꺼지는 경우가 가장 까다롭습니다. 「세션 항목 확인 뒤 delivered」 규칙과 팀 주소 기반 전달로 두 번 전달되거나 사라지는 일을 막고, 격리 시험으로 전환 직전, 도중, 직후를 확인합니다.
- **프로세스 수**: 일하는 구성원마다 pi 자식 하나가 생깁니다. 일이 끝나면 스스로 끝나고, 기기 전체 상한(5.15)이 동시 수를 묶습니다.
- **파일 제어의 지연**: `fs.watch`가 놓친 명령은 1초 폴링이 잡으므로 steer가 최대 1초쯤 늦을 수 있습니다. 모델 턴 길이에 비하면 작습니다.
- **JSON 모드 제약**: 실행 중 모델 교체(`set_model`)는 없습니다. 모델은 resume 때 바꿉니다. interrupt 뒤에는 자식이 끝나므로 이어 갈 때 resume으로 새로 띄웁니다. pi-subagents도 같습니다.

## 11. 결정(2026-12-08)

| # | 질문 | 결정 |
|---|---|---|
| Q1 | 기본 제한 시간 | run 전체에 거는 기본 제한 시간은 두지 않습니다. 멈춤 알림, 소유자 부재 정리, 선택 제한 시간으로 대신합니다(5.9). |
| Q2 | 병렬 실행 방식 | `member_run`을 한 턴에 여러 번 부르는 방식만 둡니다. 묶음 호출(`tasks`)은 두지 않습니다. |
| Q3 | 구성원의 프로젝트 신뢰 | 부모를 따릅니다. 부모의 신뢰 상태를 읽을 수 없으면 거부(`-na`)합니다(P0-6에서 확인). |
| Q4 | 설치 안내의 pi-subagents | 언급하지 않습니다. 지금 코드는 pi-subagents가 있어야 돌아가므로, 안내는 기본 백엔드를 바꾸는 4단계에서 지웁니다. 4단계에서 지웠습니다. |
| Q5 | 기기 전체 동시 구성원 상한(5.15) | 기본 20입니다(pi-subagents의 `globalConcurrencyLimit` 기본값과 같은 수). `main.json`의 `maxMembersPerHost`로 바꾸고, 0은 상한 없음입니다. |
| D5 | 원격 기기 실행 | 두지 않습니다(2026-12-08). pi-subagents의 원격 실행도 잘 동작하지 않았고, 사용자가 범위에서 빼도록 요청했습니다. 다른 기기의 일은 그 기기에서 연 팀이나 HAM으로 맡깁니다. |
| D4 | pi-subagents 백엔드 | 지웁니다(2026-12-08). 사용자 요청에 따라 한 릴리스 동안 두 백엔드를 함께 두는 기간 없이 바로 바꿨습니다. `main.json`의 `runtime` 키와 `PI_TEAM_RUNTIME`은 더 이상 읽지 않습니다. |
| D3 | 로드 범위와 메모리 | 팀장 쪽 백엔드는 팀장이나 메인 모드가 될 때만 로드하고, 구성원과 세션의 메모리가 pi-subagents를 쓸 때보다 늘지 않게 합니다(5.18). |
| D2 | 토큰 | 새 런타임은 지금보다 토큰을 더 쓰지 않습니다. 크기 예산과 캐시 규칙(5.17)을 시험과 4단계 비교로 확인합니다. |
| D1 | run별 host와 소켓 | 두지 않습니다(2026-12-08 개정). 사용자 요구 「세션별로 서버를 띄워서 과도하게 리소스를 점유하지 않도록」에 따라 JSON 모드 자식과 제어 파일로 바꿨습니다(5.15, P0-9). |
