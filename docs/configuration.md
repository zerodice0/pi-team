# 설치와 설정

이 문서는 설치와 갱신, 캐시 보존 설정, 설정 파일, preset 구조와 역할 속성을 설명합니다. [README로 돌아가기](../README.md)

## 설치

```sh
pi install git:github.com/zerodice0/pi-team
# 선택: image 역할(Codex OAuth)
npm i --prefix ~/.pi/agent/teams/vendor pi-codex-image-gen@0.3.2
```

pi는 저장소를 `~/.pi/agent/git/github.com/zerodice0/pi-team`에 받아 두고, `pi update --extensions`로 다른 확장과 함께 최신 `main`으로 갱신합니다. pi-team만 갱신하려면 `pi update git:github.com/zerodice0/pi-team`을 실행합니다. 갱신 뒤에는 입력창 위에 알림이 표시되며, 실행 중인 세션에서 `/reload`해야 새 코드를 씁니다. reviewer의 샌드박스 bash와 읽기 전용 구성원의 보고서용 `write`는 메인 세션을 다시 불러온 뒤 새로 실행한 구성원에게 적용됩니다.

pi-team은 구성원을 직접 실행하므로 다른 확장이 필요하지 않습니다. 예전 안내에 따라 설치한 pi-subagents는 pi-team이 더 이상 쓰지 않습니다. 다른 용도로 쓰지 않는다면 `pi remove npm:pi-subagents`로 지워도 됩니다.

Pi는 Git으로 설치하거나 갱신할 때 pi-team의 런타임 의존성을 설치합니다. `reviewer`는 npm이 pi-team 설치 폴더의 `node_modules/.bin`에 연결한 버전 고정 Playwright CLI를 씁니다. 브라우저 바이너리는 따로 설치해야 합니다. [Chromium 설치](roles-and-skills.md#chromium-설치)를 참고하세요.

pi-team을 고치며 쓰는 개발 기기에서는 저장소를 직접 받아 `pi install <경로>`로 연결합니다. Pi는 로컬 체크아웃의 의존성을 설치하지 않으므로, 최초 연결이나 의존성이 바뀐 갱신 뒤에는 해당 체크아웃에서 `npm install`을 실행하세요.

## 캐시 보존

이 설정은 선택 사항입니다. 팀장과 구성원은 pi-team이 캐시 보존을 정하지만, 메인 세션은 셸의 `PI_CACHE_RETENTION`을 따릅니다(pi에는 이 값을 정하는 설정 키가 없습니다). 메인 세션도 5분 넘게 쉬는 일이 잦다면 셸에 지정하거나 `~/.pi/agent/teams/main.json`에 `"cacheRetention": "long"`을 넣습니다. 메인 세션은 pi의 유휴 캐시 데우기가 동작하므로 필수는 아닙니다. 셸에 두 값(`PI_CACHE_RETENTION`, `PI_TEAM_MEMBER_CACHE_RETENTION`)이 모두 없으면, 그 호스트에서 처음 메인 세션을 시작할 때 한 번 안내합니다(기록: `~/.pi/agent/teams/notices.json`). `/team cache`는 지금 세션의 값과 출처, `main.json` 값, 새 팀장과 구성원이 받을 값, 그리고 이 세션·현재 저장소 팀장·최근 구성원 3명의 최근 캐시 쓰기 20회 가운데 1시간 캐시(`cacheWrite1h`)를 쓴 비율을 보여 줍니다. 적용 여부는 세션 기록의 이 값으로 판단합니다(macOS의 `ps eww`는 다른 프로세스의 환경을 보여 주지 않습니다).

우선순위는 다음과 같습니다.
- 메인 세션: 셸 환경 변수 → `main.json`의 `cacheRetention`·`memberCacheRetention` → pi 기본값(5분). `main.json`에 `cacheRetention`만 있으면 메인 세션의 구성원은 `short`가 되며, `/team setup`도 이 경우 구성원 값을 「지정 안 함 (cacheRetention이 있어 short)」로 보여 줍니다. `main.json`은 메인 모드를 켰는지와 관계없이 그 호스트의 모든 메인 세션에 적용됩니다.
- 팀장과 구성원: 셸 환경 변수 → pi-team 기본값(팀장 `long`, 구성원 `short`). `main.json` 값은 팀장과 구성원에게 넘어가지 않습니다.

역할별 캐시 보존은 지원하지 않습니다. 구성원은 실행을 요청한 세션의 `PI_TEAM_MEMBER_CACHE_RETENTION`을 받으며, 역할 설정이나 개별 실행 옵션으로 값을 받지 않습니다. `mobile-dev`, `modeler`, `qa-tester`만 따로 1시간으로 설정할 수는 없습니다. 셸에 `PI_TEAM_MEMBER_CACHE_RETENTION=long`을 지정하면 기존 우선순위대로 해당 세션에서 시작하는 구성원 전체에 적용됩니다. 예전 이름인 `PI_SUBAGENT_CACHE_RETENTION`과 `main.json`의 `subagentCacheRetention`도 계속 읽습니다.

```sh
# fish
set -Ux PI_CACHE_RETENTION long
# bash, zsh
export PI_CACHE_RETENTION=long
```

## 세션 인계와 유휴 캐시 워밍

- TUI에서 `/handoff [목표]`를 실행하면 초안을 편집한 뒤 새 세션을 열 수 있습니다. 목표를 생략하면 지금까지의 상태와 다음 단계를 정리합니다. 수동·자동 인계 문서는 `~/.pi/agent/handoffs/`에 저장됩니다. 문서에는 작업 내용이 포함되므로 외부에 공유하기 전에 검토하세요.
- `/auto-handoff on|off|<퍼센트>|status`로 자동 기능을 제어합니다. `PI_AUTO_HANDOFF_THRESHOLD`는 일반 세션과 메인 모드의 초기 문맥 임계값이며 기본값은 50%, `0`은 끔입니다. 명령으로 바꾼 값은 이 호스트의 `handoffs/auto-handoff.json`에 저장되며 환경 변수의 초기값보다 우선합니다. 워크트리 리드는 `PI_TEAM_LEAD_COMPACT_TOKENS`(기본 400,000토큰, 문맥 창의 최대 80%)를 사용합니다. 구성원 세션의 컴팩션은 그대로 동작합니다.
- 자동 인계는 실행 중에 임계값을 기록하고 실행이 끝난 뒤에만 세션을 바꿉니다. pi-autolearn이 먼저 캡처를 요청하면 기다립니다. 도구 호출을 막은 요약 턴을 작성하고, 요약 끝에는 이어서 할지(yes/no), 다음 행동, 사용자에게 보일 한두 줄 보고(진행하던 업무와 인계받은 핵심)를 적게 합니다. `Report` 줄이 있고 화면이 있으면 새 세션이 이 보고를 재개 여부와 관계없이 표시합니다. 문맥 임계값 때문에 전환했고 요약이 `Continue: yes`일 때만 짧은 고정 메시지로 턴을 시작하며, 이때도 이미 승인된 범위만 진행하고 새 권한이나 사용자 결정이 필요하면 묻습니다. 새 세션이 바쁘거나 대기 중인 메시지가 있거나 입력창에 글이 있으면, 메인 모드에서 우편함 이관을 확인하지 못했으면 재개를 건너뜁니다. 요약에 이 절이 없거나 형식이 맞지 않으면 사용자의 다음 입력을 기다립니다(제목의 대소문자와 `##`/`###`는 구분하지 않습니다). 유휴 4시간 뒤의 전환은 보고만 표시하고 턴을 시작하지 않습니다. 여유가 부족하거나 전환이 안전하지 않으면 현재 세션에서 컴팩션을 시도합니다(pi의 컴팩션 설정을 따릅니다).
- Anthropic에 직접 연결하는 1시간 캐시만 pi-team이 워밍합니다. 캐시에 적중하면 일반적으로 마지막 캐시 요청을 기준으로 54분 뒤에 다시 갱신하며, `cache_warm_ext`로 사용량을 기록합니다. 입력을 편집하거나 작업 중일 때는 새 갱신을 보내지 않습니다. 캐시 미스·재작성·오류가 나면 멈춥니다. 마지막 사용자 입력에서 4시간이 지나면 워밍을 멈추고, 안전한 경우에만 한 번 인계를 시도합니다. 5분 캐시는 pi 기본 기능에 맡깁니다. Pi가 확장의 사용량을 기록할 수 없는 버전에서는 1시간 워밍도 시작하지 않습니다.
- 전환 전에는 실행 중인 구성원, 아직 전달하지 않은 구성원 결과, 팀 질문·결정·메일과 TUI 입력을 확인합니다. 구성원 실행은 팀 폴더의 실행 기록(`runs/<run id>/status.json`, `delivery.json`)으로 판단합니다. 팀장도 메인 모드도 아닌 세션은 구성원을 실행하지 않으므로 이 확인을 건너뜁니다. 자동 인계로 막 열린 세션에서도 같은 방식으로 전환과 워밍을 판단하지만, 재개하거나 수동으로 바꾼 세션에서 이전 작업을 확인할 수 없다면 전환과 워밍을 보류합니다.
- 메인 모드의 자동 전환은 기본으로 켜집니다. 새 세션이 같은 팀 ID와 프리셋을 사용하고, 전환 중 도착한 메일과 결정 답변을 이어받습니다. 활성 작업이나 미전달 메일이 이미 있다면 전환을 보류합니다. `PI_AUTO_HANDOFF_MAIN_SWITCH=0`을 설정하면 메인 모드에서는 전환 대신 제자리 컴팩션을 시도합니다.
- 이전 `~/.pi/agent/extensions/handoff.ts`가 함께 로드되면 중복 명령을 감지한 pi-team이 자체 자동 인계와 워밍을 끄고 한 줄로 알립니다. 이때 Pi는 두 수동 명령에 `/handoff:1`, `/handoff:2`라는 이름을 붙입니다. 호스트마다 새 pi-team 버전을 설치한 뒤 기존 파일을 `extensions/` 밖에 백업하고 새 세션을 열거나 `/reload`하세요. `/auto-handoff status`로 새 명령의 상태를 확인할 수 있습니다.

## 설정 파일

`~/.pi/agent/teams/main.json`의 값은 `/team setup`(메인 세션)으로 바꿀 수 있습니다. 항목마다 현재 값을 보여 주고, 저장하기 전에 값을 검사하며, 잘못된 값은 파일에 쓰지 않습니다. 이 파일을 직접 고쳐도 됩니다. `/team setup`은 모르는 키, 들여쓰기, 줄바꿈 형식(CRLF 포함)을 그대로 두고, 심볼릭 링크로 연결한 파일은 링크가 가리키는 파일을 고칩니다.

| 키 | 값 | `/team setup` 항목 | 적용 시점 |
|---|---|---|---|
| `preset` | preset 이름 | 기본 preset | preset 없이 시작하는 `/team start`·`team_start`는 호출할 때마다 읽어 바로 적용, 메인 모드는 새로 시작하는 세션 |
| `cacheRetention`, `memberCacheRetention` | `long`, `short`, `none` | 캐시 보존 | 새로 시작하는 세션(셸 환경 변수가 우선) |
| `retroHosts` | SSH 대상 배열 | 회고 호스트 | `/team retro --hosts`와 호스트를 지정하지 않은 `/team ops hosts`를 실행할 때만 읽음 |
| `checkpoint` | `false` 또는 `{ "cost", "compactions" }` | 장기 실행 알림 | 구성원 세션을 시작하거나 재개할 때 |
| `decisionPages` | [결정 페이지](decision-pages.md) 참고 | 결정 페이지 | 이후 게시하는 페이지 |

임베딩 검색은 [제공 확장의 `/embedding setup`](#임베딩-검색-설정)에서 설정합니다. `/team setup`에는 이 명령의 안내만 표시합니다.

- preset: pi-team에 들어 있는 `presets.default.json` 위에 `~/.pi/agent/teams/presets.json`, 그 위에 저장소별 `<repo>/.pi/teams/presets.json`을 겹칩니다(아래 [preset 구조](#preset-구조)).
- 메인 모드와 팀 시작의 기본 preset: `~/.pi/agent/teams/main.json`의 `preset`(`/team main <preset> --default`나 `/team setup`으로 만듭니다). preset 없이 시작하는 `/team start`와 `team_start`는 호출할 때마다 이 값을 읽으므로 바로 바뀌고, 메인 모드는 새로 시작하는 세션부터 바뀝니다
- 회고 호스트: 같은 파일의 `retroHosts`는 `/team retro --hosts`를 실행할 때와, 호스트를 지정하지 않고 `/team ops hosts`를 실행할 때만 읽습니다.
- 장기 실행 알림: 같은 파일의 `"checkpoint": { "cost": 20, "compactions": 5 }`가 기본값입니다. `cost`는 양의 유한한 달러 금액, `compactions`는 양의 정수입니다. 한쪽만 적으면 다른 쪽은 기본값을 사용합니다. `"checkpoint": false`로 끄며, 잘못된 값은 경고를 표시하고 알림을 끕니다. 새로 시작하거나 재개하는 구성원 세션부터 적용합니다.
- 별칭: `~/.pi/agent/teams/aliases.json`, 또는 `<repo>/.pi/teams/aliases.json`
- 시작 제외 목록: `~/.pi/agent/teams/start-ignore`, 또는 `<repo>/.pi/teams/start-ignore`(gitignore 문법)

## Rust 도구 프로그램

읽기 전용 검토 도구(`repo_*`)와 `/team ops`는 저장소의 `tools/` 크레이트가 만드는 `pi-team-tools` 프로그램을 씁니다. 전체 설명은 [검토 도구와 운영 명령](roles-and-skills.md#읽기-전용-검토-도구와-운영-명령)에 있습니다. 설정할 것은 없고, 다음 사항만 알면 됩니다.

- `cargo`(Rust 툴체인)가 PATH에 있어야 합니다. 없으면 `https://rustup.rs`의 안내로 설치합니다. 설치하지 않아도 pi-team의 나머지 기능은 그대로 동작합니다.
- 프로그램은 도구가 처음 필요할 때 `cargo build --release --locked`로 빌드합니다. 결과물은 git이 무시하는 `tools/target/`에 생기므로 `pi update`가 설치 폴더를 갱신해도 충돌하지 않습니다. 소스(`tools/Cargo.toml`, `Cargo.lock`, `src/*.rs`)의 해시가 바뀌면, 예를 들어 `pi update` 뒤에는 다음에 필요할 때 다시 빌드합니다. 이 해시에는 운영체제와 CPU 아키텍처도 들어가므로, 다른 플랫폼에서 만든 바이너리가 같은 폴더에 있어도 그대로 쓰지 않고 다시 빌드합니다.
- 빌드는 세션을 시작할 때 백그라운드에서 시작하므로 입력을 막지 않습니다. 여러 세션이 동시에 시작해도 `tools/target/.build.lock`을 잡은 하나만 빌드하고 나머지는 결과를 기다립니다. 잠금을 쥔 프로세스가 죽었거나 빌드 제한 시간을 넘긴 잠금은 다음 세션이 넘겨받습니다.
- `cargo`가 없거나 빌드가 실패하거나 제한 시간(기본 20분)을 넘기면 그 세션의 `repo_*` 도구가 꺼지고, 도구를 처음 호출할 때 이유를 한 번 알립니다. 같은 소스로 이미 실패했다면 다시 빌드하지 않고 기록한 이유(`tools/target/.build-failed.json`)를 돌려줍니다. 다만 네트워크 오류나 제한 시간 초과처럼 일시적일 수 있는 실패는 10분이 지나면 소스가 같아도 다시 빌드합니다(`PI_TEAM_TOOLS_RETRY_MS`로 바꿉니다). 빌드 로그는 `tools/target/build.log`입니다. 소스를 고치거나 `PI_TEAM_TOOLS_REBUILD=1`을 지정하면 다시 시도합니다.

| 환경 변수 | 설명 |
|---|---|
| `PI_TEAM_TOOLS_BUILD_TIMEOUT_MS` | 빌드 제한 시간(기본 1200000, 20분) |
| `PI_TEAM_TOOLS_REBUILD=1` | 실패한 소스도 다시 빌드합니다. |
| `PI_TEAM_TOOLS_RETRY_MS` | 일시적일 수 있는 빌드 실패를 다시 시도하기까지의 시간(밀리초, 기본 600000)입니다. |
| `PI_TEAM_TOOLS_DIR` | 다른 크레이트 경로. 빌드 테스트가 작은 크레이트를 빌드하는 데 씁니다. |

## 임베딩 검색 설정

`team_skills`는 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)를 통해 스킬의 의미 유사도를 계산합니다. 같은 pi 세션에 제공 확장이 없거나 임베딩 서버를 쓸 수 없으면 단어 검색으로 돌아가고 이유를 표시합니다. 서버 주소와 사용 여부는 제공 확장이 `~/.pi/agent/embedding.json`에 저장합니다.

```json
{
  "mode": "on",
  "url": "http://server.example:18765",
  "timeoutMs": 2000
}
```

| 키 | 값 | 설명 |
|---|---|---|
| `mode` | `on`(기본값) 또는 `off` | `off`면 서버에 연결하지 않고 단어 검색만 씁니다. |
| `url` | `http(s)` 주소 | 비어 있으면 서버를 쓰지 않습니다. 서버 설치 방법과 API 요구사항은 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2) 문서를 참고하세요. 원격 서버에 `http` 주소를 쓰면 스킬 검색 질의가 암호화되지 않은 채 전송되므로, 신뢰할 수 있는 네트워크나 `https` 주소를 쓰세요. |
| `timeoutMs` | 100~120000 (기본값 2000) | `team_skills` 한 번의 호출이 서버를 기다리는 전체 시간입니다. 질의와 스킬 문서 벡터 계산이 이 시간을 나눠 씁니다. 시간 안에 스킬 벡터를 다 계산하지 못하면 그 호출은 단어 검색으로 답하고, 벡터는 백그라운드에서 요청당 이 값과 15초 가운데 큰 쪽의 제한으로 채웁니다. |

- **첫 질문:** 주소가 없고 모드가 `on`이면 제공 확장이 첫 검색 시도에 서버를 쓸지 한 번 묻습니다. 서버 주소 입력, 사용 안 함, 이번 세션은 건너뛰기, 하루 동안 묻지 않기 중에서 고릅니다. 화면이 없는 세션과 구성원 세션에서는 묻지 않습니다.
- **바꾸는 방법:** 제공 확장의 `/embedding setup`에서 서버 주소와 사용 여부를 바꿉니다. `/embedding status`로 연결 상태를 확인할 수 있습니다. 파일을 직접 고쳐도 됩니다. 파일을 읽을 수 없으면 단어 검색 결과와 함께 그 이유를 보여 줍니다.
- **서버를 찾지 못할 때:** 연결 거부, DNS 실패, 질의 요청의 시간 초과, 사용할 수 없는 응답이 나면 서버를 5분 동안 건드리지 않고 단어 검색을 씁니다. 스킬 문서 요청이 제한 시간을 넘기면 문서 임베딩만 30초 동안 멈추고, 질의는 계속 서버에 보냅니다. 호출자가 정한 전체 시간 제한에 걸려 끊긴 요청은 아무것도 멈추지 않습니다. 서버가 모델을 읽는 중이면 몇 초 뒤에 다시 시도합니다.

## preset 구조

기본 preset은 저장소의 [`presets.default.json`](../presets.default.json)에 있습니다. 파일은 세 부분으로 이루어집니다.

- **`models`:** 모델 별칭입니다. 예: `"opus": "anthropic/claude-opus-5-5"`, `"astra": "openai-codex/gpt-6.3-astra"`. 새 모델이 나오면 이 줄만 바꾸면 그 별칭을 쓰는 모든 preset에 반영됩니다.
- **`presets.base`:** 모든 역할(스킬, MCP, 프롬프트 등)을 한 번만 정의하는 추상 preset입니다. 역할의 `models`에는 실제 모델 대신 슬롯 이름(`@lead`, `@build`, `@deep`, `@scout`, `@vision`, `@modeler`, `@write`, `@image`)을 적습니다.
- **나머지 preset:** `extends`로 상속하고, 슬롯(`slots`)과 바뀌는 역할(`roles`)만 적습니다. 역할에 `null`을 주면 그 역할을 뺍니다. 후보는 `별칭:사고수준`(예: `opus:high`)이나 `provider/model:사고수준`으로 적습니다.

| preset | 팀장(orchestrator) | 구성원 | 용도 |
|---|---|---|---|
| `mix` | opus:high → astra:xhigh | 구현은 Codex 우선(task와 구현 역할 astra:high → sonnet:high, scout luna:max → haiku:medium), `modeler`는 astra:high → opus:high, 설계·검토·문서는 Claude 우선(opus:high → astra:high) | 두 계정을 고루 쓸 때 |
| `mix-astra` | astra:high → opus:high | `task`는 sonnet:high → astra:high, 구현과 QA는 astra:high → sonnet:high, 나머지는 `mix`와 같음 | GPT-6.3 Astra에 조율·구현·QA를 맡기고 Sonnet에 일반 작업을 맡길 때 |
| `advanced` | fable:high → opus:high | `mix`와 같음 | 더 강한 팀장이 필요할 때 |
| `mix-gemini` | opus:high → astra:xhigh | `task`는 Gemini 4 Neon `high`(agy), 이미지 생성·편집을 맡는 선택 역할 `agy` 추가, 나머지는 `mix`와 같음 | 범용 구현과 이미지 생성·편집에 Antigravity CLI를 쓸 때 |
| `gemini` | astra:xhigh → opus:high | `task`는 Gemini 4 Neon `high`(agy), `frontend-dev`·`mobile-dev`·`game-dev`·`cloud-dev`는 Gemini 4 Carbon `high`(agy), 나머지는 `mix`와 같음 | 범용 구현과 전문 개발에 Google AI Pro를 쓸 때 |
| `claude` | opus:high | task와 구현 역할 sonnet:high → opus:high, 설계·검토 opus:high, scout haiku, image 역할 없음 | Claude 계정만 쓸 때 |
| `claude-advanced` | fable:xhigh → opus:xhigh | opus·sonnet, image 역할 없음 | Claude만 쓰면서 더 강한 팀이 필요할 때 |
| `codex` | astra:xhigh → astra:high | `task`와 구현 역할은 astra:high → luna:high, scout는 luna:max → astra:medium | Codex 계정만 쓸 때 |
| `codex-advanced` | astra:high → astra:xhigh | `task`와 구현 역할은 astra:high → astra:medium, 나머지는 `codex`와 같음 | 구현 예비 후보도 Astra로 둘 때 |

`base`는 `agy` 역할을 정의하지 않습니다. 기본 preset 중 이미지 생성·편집을 맡는 별도 역할 `agy`를 제공하는 것은 `mix-gemini`뿐입니다. `agy`를 직접 시작·재개하거나 `/team preset show mix-gemini`를 실행하면 브리지를 사용할 수 없는 이유를 확인할 수 있습니다.

호스트나 저장소 preset 파일에서 `presets.base.roles.agy`를 설정하면, `base`를 상속하는 모든 preset에 `agy` 역할을 추가합니다. 새 역할에 `description`이 없으면 그 역할만 제외되고 `/team preset show`에 이유가 표시됩니다. `description`만 있고 실행 방식과 모델 후보가 없으면, `mix-gemini`를 제외한 기본 preset 8개가 `Invalid role`로 판정되어 목록에서 빠집니다. `base`의 설정을 제거하고 `mix-gemini`를 선택하세요. 이 preset에서만 `agy` 설정을 바꾸려면 `presets.mix-gemini.roles.agy`를 수정하세요. 저장소 preset에서는 `runtime`, `agyModel`, `effort`를 지정할 수 없습니다.

두 Gemini preset에서 Gemini 모델은 Google AI Pro 구독으로 Antigravity CLI(`runtime: "acp:agy"`)를 통해서만 실행합니다. Neon과 Carbon은 Pro의 Gemini 사용 한도를 공유합니다. ACP 역할에는 예비 모델 후보가 없습니다. 브리지를 사용할 수 없으면 두 preset 모두 `task`를 실행할 수 없으므로 새 팀 시작과 메인 모드 전환을 거절합니다. `/team main <preset> --default`, `/team setup` 또는 preset 편집기로 호스트 기본값을 저장할 때는 그 이유를 경고로 표시하고 현재 메인 모드는 바꾸지 않습니다. 새 세션에서 호스트 기본 preset을 적용할 때는 브리지를 확인하지 않습니다. 브리지를 사용할 수 없으면 첫 프롬프트에서 Antigravity CLI를 쓰는 역할을 숨기고 그 이유를 사용자에게 알립니다. Carbon 모델 ID `gemini-4-carbon`은 실제 CLI에서 확인하지 못했습니다.

호스트 파일에서 이 두 preset을 고칠 때는 주의할 점이 있습니다. 같은 이름의 preset은 역할 단위로 기본값과 얕게 합쳐지므로, agy 역할에 `models`만 적으면 기본값의 `runtime: "acp:agy"`가 남아 검증에 실패하고 preset이 목록에서 빠집니다. 그 역할을 pi 모델로 돌리려면 preset에 `replace: true`를 적고 preset 전체를 다시 씁니다. 또 호스트 파일에서 `mix`의 `task`나 개발 역할 네 개에 `mcp`를 더하면, 그 역할을 agy로 바꾸는 Gemini preset이 `mcp`까지 상속받아 검증에 실패합니다(agy 역할은 `mcp`를 가질 수 없습니다).

호스트 파일과 저장소 파일은 `"version": 2`를 적고, 바꿀 부분만 씁니다. `models`는 별칭 단위로, 같은 이름의 preset은 슬롯과 역할 단위로 아래 층에 합쳐집니다.

```json
{
  "version": 2,
  "models": { "opus": "anthropic/claude-opus-6" },
  "presets": {
    "claude": { "slots": { "lead": ["fable:high", "opus:high"] } },
    "game": { "extends": "mix", "description": "Game work", "roles": { "modeler": null, "task": { "max": 5 } } }
  }
}
```

호스트나 저장소의 버전 2 설정에서 하위 층에 이미 있는 preset을 수정하면서, 그 preset과 상속받은 preset 어디에도 없는 구성원 역할을 추가하려면 한 줄짜리 `description`을 써야 합니다. 설명이 없으면 그 역할만 제외하고 나머지 변경 사항은 그대로 적용합니다. 새 이름으로 만든 preset이나 `"replace": true`로 통째로 대체한 preset은 설명이 없는 역할도 유지합니다. 기존 역할의 모델이나 스킬만 바꿀 때도 설명을 다시 쓸 필요가 없습니다. 제외된 역할의 파일 경로, preset 이름과 역할 이름은 `/team preset show --text`에 나옵니다. `/team start`, `/team delegate`, `/team preset use`도 해당 preset을 쓰면 경고를 표시합니다. 메인 모드에서는 같은 경고를 세션당 한 번 표시합니다. 제외된 역할에 위임을 요청하면, 메인 모드는 요청을 거부하고 해당 파일에 역할 설명을 추가하거나 역할을 삭제하라고 안내합니다.

저장소의 `<repo>/.pi/teams/presets.json`은 내려받은 저장소에 들어 있을 수 있으므로, 사용자 권한으로 실행되는 항목은 적용하지 않습니다. 이 층에서는 다음을 무시합니다.

- 역할의 `extensions`와 `mcp`
- 하위 층(기본 preset과 호스트 파일)에서 읽기 전용인 역할을 `readOnly: false`로 풀거나, 통째로 대체하면서 `readOnly`를 빼는 것
- `tools` 목록에 `bash`, `write`, `edit`을 넣는 것
- preset을 통째로 대체하거나 상속하면서 역할을 다시 정의할 때, 하위 층에서 그 역할에 없던 `bash`, `write`, `edit`이 생기는 것. 하위 층이 `tools` 목록으로 제한한 역할은 그 제한을 유지합니다
- 하위 층에 없던 `image` 역할을 추가하는 것. 이 역할은 사용자의 Codex 인증으로 이미지를 만드는 확장을 실으므로 거부합니다
- 하위 층이나 상속받은 preset에 없는 새 역할을 `tools`와 `readOnly` 없이 추가하는 것. 이런 역할은 읽기 전용으로 시작합니다. `write`는 보고서 폴더로 한정하며 `edit`와 `bash`는 주지 않습니다. 이 경우도 경고로 알립니다. `tools`에 읽기 도구만 적으면 그대로 적용합니다.

무시한 항목은 해당 preset의 경고로 한 번 알려 주며, `/team preset show --text`와 팀 시작 결과에 나옵니다. 모델, 스킬, `prompt`, `max`, `description`과 새 역할 추가는 적용되지만, 새 역할은 위처럼 읽기 전용으로 시작합니다. 확장, MCP, 권한 확대가 필요하면 `~/.pi/agent/teams/presets.json`에 씁니다. 호스트 파일과 기본 preset에는 이 제한이 없습니다.

`version`이 없는 예전 형식(`{ "<preset>": { "<role>": {...} } }`)도 읽지만, 그 preset은 같은 이름의 기본 preset을 통째로 대체합니다. 그래서 별칭 변경이 반영되지 않습니다. 잘못된 preset이 하나 있어도 그 preset만 빠지고 나머지는 동작하며, 이유는 `/team preset show --text`에 나옵니다.

팀을 시작할 때 preset의 첫 후보에 로그인되어 있지 않은 역할이 있으면 경고합니다. 예를 들어 Claude만 로그인된 호스트에서 `mix`를 고르면 이 경고가 나오며, 이때는 `claude` preset을 쓰는 편이 맞습니다.

### 이 기기에서 preset 편집하기

`/team preset show [preset]`을 실행하거나 `/team routes`에서 `Tab`을 누르면 「이 기기」 탭을 열 수 있습니다. `[shipped]`는 저장소에 포함된 기본값이고, `[device]`는 선택한 preset에서 직접 재정의한 값으로 `r`을 눌러 되돌릴 수 있습니다. `[device definition]`은 되돌릴 기본값이 없는 기기 설정입니다. `[inherited device: 이름]`은 상위 preset의 기기 설정을 상속했다는 뜻이고, `[via @슬롯: device 이름]`은 해당 기기의 슬롯을 사용한다는 뜻입니다. 이 탭에서 보는 값에는 저장소별 `.pi/teams/presets.json`이 섞이지 않습니다. 런타임에서는 저장소별 설정이 여전히 우선 적용됩니다.

- `p`로 preset을 고르고, `n`으로 기존 preset을 `extends`로 상속하는 새 preset을 만듭니다. `d`를 누르고 확인하면 현재 선택한 **저장된** preset이 이 기기의 기본값이 됩니다. 이 동작은 `/team main <preset> --default`와 같은 `main.json` 설정을 바꾸지만, 현재 세션은 전환하지 않습니다. `--model`을 지정하지 않고 새 세션을 시작하거나 preset을 생략해 새 팀을 만들 때 이 기본값을 씁니다. 현재 세션을 전환하려면 `/team main <preset>`을 실행합니다.
- `↑↓`로 슬롯이나 역할을 고르고 `Enter`로 후보 목록을 엽니다. `+`와 `-`로 후보를 추가하거나 빼고, `Shift+↑↓`로 순서를 바꾸며, `←→`로 선택한 후보의 effort를 바꿉니다. 후보를 추가할 때 pi의 선택 창에서 모델 별칭이나 등록된 모델을 고릅니다. 역할의 후보를 편집하면 그 역할에 모델 목록을 직접 지정합니다.
- 역할을 편집할 때 `a`를 누르면 `acp:agy`로 바꾸거나 agy 모델과 effort를 지정할 수 있습니다. 쓰기 가능한 구성원 역할에만 쓸 수 있고, 해당 역할에 MCP가 있으면 적용할 수 없습니다. 브리지를 사용할 수 없어도 이 설정을 편집하고 저장할 수 있습니다. 모델을 고를 때는 현재 값을 유지하는 옵션이 기본으로 선택됩니다. 다른 모델 ID를 입력하거나 CLI 기본 모델을 선택할 수도 있습니다. CLI 기본 모델을 선택해 상속한 모델 ID를 지울 때는 기기 파일에 `"agyModel": null`을 저장합니다. ACP 역할에서 `+`로 Pi 후보를 추가하면 일반 모델 라우팅으로 돌아갑니다. 호스트 파일에서는 이 전환을 `"runtime": "pi"`로 표시합니다. `r`은 선택한 preset에 직접 지정한 슬롯 후보나 역할의 모델 관련 항목을 지워 상속한 값으로 되돌립니다. 역할에 적어 둔 설명, 도구, 스킬 등은 그대로 둡니다.
- `s`를 누르면 검증한 변경 내역이 나옵니다. `↑↓`로 내용을 읽은 뒤 `Enter`를 눌러 저장하거나 `Esc`로 취소합니다. 잘못된 값은 저장하지 않고 화면에서 이유를 알려 줍니다. `Esc`로 화면을 닫을 때 저장하지 않은 변경을 버릴지 확인합니다.

변경 사항은 `~/.pi/agent/teams/presets.json`에 버전 2 형식으로 저장합니다. 바꾼 부분만 덧붙이며, 파일에 있던 다른 preset과 설정은 유지합니다. 예전 평면 형식의 파일은 처음 저장하기 전에 검토 화면에서 변환을 알립니다. 변환할 때는 기존 preset의 대체 동작을 유지하도록 `"replace": true`를 붙입니다. 파일이 심볼릭 링크이면 링크를 그대로 두고 대상 파일을 갱신하며, 기존 파일 권한은 유지합니다. 저장소별 `.pi/teams/presets.json`은 수정하지 않습니다.

새 worktree 팀에는 고친 preset이 적용됩니다. 이미 만든 worktree 팀은 처음에 저장한 `preset.json`을 계속 씁니다. 메인 모드에서는 새 턴을 시작하거나 다음에 위임할 때 preset을 다시 읽습니다. 실행 중인 구성원과 메인 세션의 현재 모델·effort는 바뀌지 않습니다. 현재 모델·effort를 preset에서 다시 고르려면 `/team main <preset>`을 실행합니다.

## 역할 설정

일반 역할은 `models`에 pi 모델의 fallback 순서를 지정하며, 슬롯 이름도 쓸 수 있습니다. `runtime: "acp:agy"`는 Antigravity CLI를 쓰는 구성원 역할을 지정합니다. 이 역할은 `models`를 비우거나 생략합니다. 모델은 선택 속성 `agyModel`에 CLI 모델 ID로, 추론 강도는 선택 속성 `effort`에 `low`, `medium`, `high`, `xhigh` 중 하나로 지정합니다. 둘 다 생략하면 CLI의 기본 설정을 따릅니다. `gemini-4-hydrogen-high`처럼 강도 접미사가 붙은 모델 ID만 지정해도 됩니다. `effort`를 함께 지정하면 접미사와 일치해야 합니다. `runtime`, `agyModel`, `effort`는 기본 preset과 호스트 preset에서 적용하며, 저장소 preset에서는 무시합니다. `acp:agy` 역할에는 `readOnly: true`와 `mcp`를 지정할 수 없습니다.

각 역할에는 다음 속성을 함께 쓸 수 있습니다.

| 속성 | 뜻 |
|---|---|
| `description` | 한 줄 설명. 팀장이 역할을 고를 때 보는 목록과 agent 설명에 들어갑니다. |
| `skills` | 팀원에게 줄 스킬 이름을 나열합니다. 스킬은 프로젝트, pi-team의 `role-skills/`, 또는 `~/.agents/skills`처럼 pi가 검색하는 위치에 있어야 합니다. 저장소의 `.pi/teams/presets.json`에서 `.omp/skills`, `.pi/skills`, `.agents/skills`에 둔 스킬을 `skills`, `optionalSkills`, `core`에 지정하면 해당 역할에만 기본으로 제시합니다. 기본·호스트 preset의 지정만으로는 다른 역할에서 저장소 스킬을 숨기지 않습니다. 저장소 preset에서 어떤 역할에도 지정하지 않은 스킬은 모든 역할에 기본으로 제시합니다. 호스트의 `~/.agents/skills` 또는 Pi 사용자 디렉터리의 `skills`를 가리키는 경로는 저장소 스킬로 보지 않습니다. 이름이 같으면 프로젝트, pi-team 역할 스킬, 호스트 스킬 순서로 선택합니다. 스킬 검색에는 pi의 `settings.json`에 등록한 스킬 경로도 포함됩니다. 상대 경로는 프로젝트 설정이면 프로젝트의 `.pi`에서, 사용자 설정이면 pi 사용자 디렉터리에서 해석합니다. |
| `optionalSkills` | 팀원에게 줄 선택 스킬 이름을 나열합니다. `skills`와 같은 이름 형식을 쓰지만, 검색할 수 없거나 모델 호출이 비활성화된 스킬은 팀원의 목록과 `team_skills`의 기본 목록에서 뺍니다. 같은 이름을 `skills`에도 넣으면 필수 스킬로 남습니다. |
| `core` | 핵심 스킬의 본문 전체를 구성원 프롬프트에 처음부터 넣습니다. 본문이 매 턴 실리므로 역할의 기본 작업 방식을 정하는 스킬만 넣습니다. 기본 preset에서 `animator`는 `opentoonz-native-animation`을, `modeler`는 `blender-core`와 `model-delivery-checks`를, `video-editor`는 `video-edit-process`를 핵심 스킬로 씁니다. 찾지 못한 이름은 일반 `skills`처럼 목록에 실립니다. |
| `mcp` | 팀원 전용 확장 이름 목록. MCP 서버를 쓰는 `blender`와 `rea`, 그리고 읽기 전용 검토 도구 `repo_*`를 등록하는 `review`가 있습니다. `review`는 `scout`, `planner`, `reviewer`, `ux-reviewer`, `security-reviewer`에 지정되어 있으며, 이 도구들은 쓰기 도구가 아니므로 `readOnly` 판정과 보고 파일 요구에 영향을 주지 않습니다. [검토 도구](roles-and-skills.md#읽기-전용-검토-도구와-운영-명령) |
| `tools`, `extensions`, `readOnly`, `max`, `prompt` | 도구 목록, 팀원 전용 확장, 읽기 전용 여부, 동시 실행 상한, 추가 프롬프트. `readOnly`는 `edit`를 빼고 `write`를 `~/.cache/pi-team/reports/` 아래로 제한합니다. 기본 `planner`와 `reviewer`의 `bash`는 샌드박스에서만 실행합니다. `security-reviewer`처럼 `bash`를 별도로 받은 다른 역할에는 이 샌드박스가 적용되지 않으므로, bash로 파일을 바꾸지 않는다는 조건은 프롬프트로 지킵니다. |

```json
"modeler": {
  "models": ["@modeler"],
  "description": "3D work in its own headless Blender",
  "core": ["blender-core", "model-delivery-checks"],
  "skills": ["blender-hardsurface-modeling", "blender-retopology-uv", "blender-asset-qa", "reference-to-3d"],
  "mcp": ["blender"]
}
```

위 예시는 `modeler` 스킬 목록을 줄여서 직접 설정하는 방법을 보여 줍니다. 기본 preset은 핵심 스킬 외에 Blender 묶음의 나머지 스킬 27개, `sculta-hard-surface`, `character-modeling-process`, `mech-modeling-process`, `environment-shot-stages`, `cinematic-camera-move`, `model-production-planning`, `model-visual-review`, 그리고 `reference-to-3d`를 비롯한 [`cc-blender` 재현 스킬](../role-skills/cc-blender/PROVENANCE.md) 21개를 `skills` 목록에 넣습니다.
