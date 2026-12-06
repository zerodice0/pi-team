# pi-team

`pi-team`은 [pi](https://pi.dev) 1.6+ 확장입니다. 필요할 때만 서브에이전트 **팀**을 띄워 작업을 맡깁니다. `/team start`로 만든 팀마다 다음이 따로 주어집니다.

- git worktree 하나와 branch `pi-team/<team>`
- 사용자가 직접 대화하는 **팀장**(worktree에서 메인 모드처럼 도는 대화형 pi 세션: 실제 orchestrator 모델로 작은 일은 직접 하고 나머지는 팀원에게 맡김)
- 팀장이 [pi-subagents](https://www.npmjs.com/package/pi-subagents)로 위임하는 역할별 팀원(task, scout, reviewer, vision, art-reviewer, image, modeler, animator, video-editor 등)

`/team main`을 켜면 메인 세션이 자기 팀의 팀장이 됩니다. 메인 팀에는 별도 worktree가 없지만, 팀장과 구성원의 상태 및 구성원의 실행 통계는 worktree 팀과 같은 방식으로 기록합니다.

메인 pi 세션의 모델과 도구는 `/team main`을 실행하지 않는 한 바뀌지 않습니다. 설계 전문은 [`docs/DESIGN.md`](docs/DESIGN.md)에 있습니다.

## 주요 기능

- **역할 → 모델 preset:** 팀원 역할은 virtual model(`team/<preset>.<role>`)로 등록되며, fallback 체인과 cooldown을 따라 모델을 고릅니다. preset은 상속 구조이므로, 새 모델이 나오면 모델 별칭 한 줄만 바꿉니다. 기본 preset은 `mix`, `advanced`, `claude`, `claude-advanced`, `codex`, `codex-advanced`입니다.
- **메인 모드(`/team main <preset>`):** 메인 세션이 preset의 orchestrator 모델로 실행되고, 역할별 agent(`pi-team.<role>`)에게 바로 위임합니다.
- **서브에이전트 들여다보기:** 팀장 화면 아래의 pi-subagents FleetView에서, 입력창이 비어 있을 때 `↓`나 `←`를 누르면 실행 중인 구성원 목록이 열립니다. `/subagents-fleet`은 구성원의 대화·도구 기록을 실시간으로 보고, `s`로 지시를 보내고, `D`로 멈출 수 있는 inspector입니다. Herdr 안에서는 `H`로 구성원 대시보드를 옆 pane에 엽니다.
- **팀 메시징:** 메인 팀과 worktree 팀은 파일 우편함으로 메시지를 주고받고 `replyTo`로 스레드를 잇습니다. 다른 팀과는 팀장끼리만 주고받습니다. 메인 모드를 켜면 메인 세션도 자기 팀의 팀장 주소로 보내고 받습니다.
- **`/team board`:** 팀의 목표와 worktree, 구성원별 모델과 상태, 현재 사용 중인 도구, 메시지와 요약을 보여 주는 오버레이입니다. 이 세션에서 메인 모드로 위임한 작업과 구성원의 보고도 볼 수 있습니다.
- **갱신 알림:** pi는 확장 코드를 프로세스가 시작할 때(또는 `/reload` 때) 한 번만 읽습니다. `pi update`나 `git pull`로 pi-team이 바뀌어도 실행 중인 세션은 예전 코드로 계속 돌고, `/new`나 `/resume`으로도 바뀌지 않습니다. 세션이 읽어 둔 커밋과 체크아웃의 현재 커밋이 다르면 입력창 위에 `updated on disk, /reload to use: pi-team a2981d5→b7a2ceb` 한 줄이 나옵니다. `updates.ts`는 다른 pi 확장에 그대로 복사해 쓸 수 있고, 여러 확장이 함께 바뀌어도 한 줄로 모아 보여 줍니다.
- **상태 줄 widget:** 편집창 위의 한 줄에 팀 이름과 진행 상황(`teams: …`)을 보여 줍니다. 메인 모드에서는 위임 전부터 `teams:`의 맨 앞에 이 세션의 메인 팀 이름과 preset, 현재 상태를 표시합니다. 메인 모드를 끄면 이 팀은 상태 줄에서 사라집니다. fullscreen 모드에서는 이 줄을 누르면 팀 패널이 열리고 닫힙니다.
- **팀 패널(`ctrl+shift+t`·`alt+t`):** 대화를 계속하면서 볼 수 있도록 화면 오른쪽에 떠 있는 패널입니다. 자기 팀의 실행 중인 구성원은 현재 단계와 모델, 맡은 작업 이름과 도구 실행 경과 시간을 두 줄로 보여 줍니다. 작업 이름과 단계에 포함된 토큰이나 비밀번호 등은 기록하기 전에 `***`로 가립니다. 다른 팀에는 제목과 목표, 인원수, 메인 세션에서 마지막으로 보낸 위임을 표시합니다. `/team effort`나 `/team model`로 역할의 설정을 바꾸면 자기 팀 카드와 보드의 Team 탭에 `routes: task low · scout sonnet-5-5`처럼 변경한 값이 표시됩니다. 패널에는 다음 새로고침 때 반영되며, 한 줄에 들어가지 않는 역할은 `+N`으로 표시합니다. 두 설정을 모두 기본값으로 되돌리면 이 줄이 사라집니다. 목록에는 현재 저장소의 worktree 팀과 이 세션의 메인 팀이 나옵니다. 패널과 보드는 자기 팀을 맨 위에 두고 `this session`으로 표시합니다. 메인 모드를 켜면 Git 저장소 밖에서도 이 세션의 메인 팀이 나타나며, 아직 구성원이 없으면 작업을 위임할 때 여기에 표시된다는 안내가 나옵니다. 메인 모드를 끄면 이 팀은 목록에서 사라집니다. 다른 세션의 메인 팀은 같은 Git 저장소에서 실행 중인 구성원이 있을 때만 나옵니다. 다른 저장소의 worktree 팀은 아래 테두리에 개수만 표시하며, `/team board`에서 `a`를 누르면 볼 수 있습니다. `⋮ subagents`에는 팀에 표시된 구성원을 제외한 이 세션의 백그라운드 서브에이전트가 나옵니다. 패널이 보이는 동안에는 pi-subagents의 async widget을 숨깁니다. fullscreen 모드에서는 제목 줄을 마우스로 끌어 옮길 수 있으며, 위치는 다음 실행에도 유지됩니다.
- **Herdr 연동:** [Herdr](https://herdr.dev) 안에서 실행하면 팀마다 `herdr worktree create`로 workspace를 만들고 팀장을 실행합니다. Herdr 밖에서는 worktree만 만들고 팀장 실행 명령을 안내합니다.
- **팀 별칭:** 「그래픽 팀에게 위임해 줘」처럼 자연어로 팀을 지정해 위임할 수 있습니다.
- **팀 제목:** 패널, board, widget, Herdr는 팀 ID 대신 「🐙 폴더블 시뮬레이터 동작 검증」처럼 아이콘과 제목으로 팀을 보여 줍니다. 메인 모델은 팀을 만들 때 제목(`title`)과 영어 ID(`name`)를 함께 정하고, 제목이 없으면 목표의 첫 문장을 씁니다. `/team title`로 언제든 바꿀 수 있습니다.
- **팀 아이콘과 Herdr 표시:** 팀마다 아이콘(별칭의 `icon`, `--icon`, 또는 기본 동물 이모지)과 설명이 붙습니다. 아이콘을 지정하지 않으면 팀을 만들 때 동물 이모지 62개 중 이 기기의 팀 기록에 없는 것을 팀 ID 해시로 고릅니다. 팀이 멈추거나 작업을 마쳐도 기록이 남아 있으면 아이콘을 사용 중으로 봅니다. 62개가 모두 사용 중일 때만 해시로 고른 첫 후보를 다시 씁니다. Herdr 안의 팀장은 사이드바용 토큰 `$team`(무슨 팀인지)과 `$team_now`(지금 하는 일)를 보고합니다.

## 설치

```sh
pi install npm:pi-subagents
pi install git:github.com/zerodice0/pi-team
# 선택: image 역할(Codex OAuth)
npm i --prefix ~/.pi/agent/teams/vendor pi-codex-image-gen@0.3.2
```

pi는 저장소를 `~/.pi/agent/git/github.com/zerodice0/pi-team`에 받아 두고, `pi update --extensions`로 다른 확장과 함께 최신 `main`으로 갱신합니다. pi-team만 갱신하려면 `pi update git:github.com/zerodice0/pi-team`을 실행합니다. 갱신한 뒤 실행 중인 세션은 `/reload`해야 새 코드를 쓰며, 그때까지 입력창 위에 갱신 알림 줄이 나옵니다.

pi-team을 고치며 쓰는 개발 기기에서는 저장소를 직접 받아 `pi install <경로>`로 연결합니다. 이 경우에는 그 체크아웃이 그대로 실행됩니다.

선택: 팀장과 구성원은 pi-team이 캐시 보존을 정하지만, 메인 세션은 셸의 `PI_CACHE_RETENTION`을 따릅니다(pi에는 이 값을 정하는 설정 키가 없습니다). 메인 세션도 5분 넘게 쉬는 일이 잦다면 셸에 지정하거나 `~/.pi/agent/teams/main.json`에 `"cacheRetention": "long"`을 넣습니다. 메인 세션은 pi의 유휴 캐시 데우기가 동작하므로 필수는 아닙니다. 셸에 두 값(`PI_CACHE_RETENTION`, `PI_SUBAGENT_CACHE_RETENTION`)이 모두 없으면, 그 호스트에서 처음 메인 세션을 시작할 때 한 번 안내합니다(기록: `~/.pi/agent/teams/notices.json`). `/team cache`는 지금 세션의 값과 출처, `main.json` 값, 새 팀장과 구성원이 받을 값, 그리고 이 세션·현재 저장소 팀장·최근 구성원 3명의 최근 캐시 쓰기 20회 가운데 1시간 캐시(`cacheWrite1h`)를 쓴 비율을 보여 줍니다. 적용 여부는 세션 기록의 이 값으로 판단합니다(macOS의 `ps eww`는 다른 프로세스의 환경을 보여 주지 않습니다).

우선순위는 다음과 같습니다.
- 메인 세션: 셸 환경 변수 → `main.json`의 `cacheRetention`·`subagentCacheRetention` → pi 기본값(5분). `main.json`에 `cacheRetention`만 있으면 메인 세션의 서브에이전트는 `short`가 됩니다. `main.json`은 메인 모드를 켰는지와 관계없이 그 호스트의 모든 메인 세션에 적용됩니다.
- 팀장과 구성원: 셸 환경 변수 → pi-team 기본값(팀장 `long`, 구성원 `short`). `main.json` 값은 팀장과 구성원에게 넘어가지 않습니다.

```sh
# fish
set -Ux PI_CACHE_RETENTION long
# bash, zsh
export PI_CACHE_RETENTION=long
```

## 사용법

| 명령 | 설명 |
|---|---|
| `/team start [preset or alias] [--title 제목] [--name X] [--base REF] [--icon 🎨] -- <목표>` | 팀을 만들고 팀장을 띄웁니다. preset을 생략하면 이 호스트의 기본 preset(`/team main <preset> --default`로 정한 값)을 쓰고, 기본값이 없으면 preset을 적으라고 안내합니다. 메인 모델의 `team_start`도 사용자가 preset을 말하지 않으면 생략합니다. `--title`은 다음 옵션 전까지의 단어를 모두 제목으로 씁니다. `--name`은 팀 ID(영어 한 단어, 소문자·하이픈으로 정리)입니다. |
| `/team title <team> <제목>` | 팀 제목을 바꿉니다. 팀장 세션에서는 `/team title <제목>`입니다. ID, branch, 주소는 그대로이고 Herdr workspace 이름(터미널 창 제목)도 함께 바뀝니다. 팀장은 시작할 때마다 workspace 이름을 제목에 맞춥니다. |
| `/team goal <team> <목표>` | 팀 목표를 바꿉니다. 팀장 세션에서는 `/team goal <목표>`로 실행합니다. 패널과 보드에는 새 목표가 바로 표시되지만, 실행 중인 팀장은 다시 시작해야 새 목표가 담긴 시스템 프롬프트를 읽습니다. 메인 팀에는 목표가 없어 이 명령을 쓸 수 없습니다. |
| `/team delegate <alias> -- <작업>` | 별칭에 해당하는 기존 팀에 작업을 보내고, 팀이 없으면 새로 만듭니다. |
| `/team stats [role]` · `/team stats import` · `/team stats retro <team>` | 메인 팀과 worktree 팀의 역할별 실행 기록(턴 수, 최대 문맥, 캐시 읽기, 비용)과 스킬 사용(목록에 실렸는지, 실제로 읽혔는지)을 보여 줍니다. `import`는 기록 기능이 생기기 전에 끝난 팀의 세션 파일에서 기록을 만듭니다(`--dry-run`을 지원합니다). 메인 팀은 구성원 기록만 집계합니다. `retro`는 한 팀의 회고 초안을 보여 줍니다. |
| `/team retro [--since <YYYY-MM-DD>] [--all] [--json \| --hosts]` | 모든 저장소의 현재 팀과 보관한 팀을 대상으로, 저장된 워크트리 회고와 메인 모드 활동을 나눠 보여 줍니다. 날짜를 생략하면 현지 시각으로 이번 주 월요일부터 봅니다. 워크트리 초안은 저장 시각과 함께 최신 10개를 보여 주며, `--all`로 모두 볼 수 있습니다. 합계에는 생략한 초안도 포함하며 회고를 새로 쓰지는 않습니다. `--json`은 이 호스트의 JSON을 출력하고, `--hosts`는 여러 호스트의 JSON을 한 파일에 저장합니다. |
| `/team board` | 상태판 overlay를 엽니다. 팀 패널과 같은 테두리와 색을 쓰며, 위쪽 테두리의 탭으로 Teams·Team·Messages·Summary를 고릅니다. `↑↓` 선택·스크롤, `PgUp`/`PgDn` 페이지 이동, `enter` 선택한 팀으로 이동(Herdr 안에서는 해당 pane으로 이동하고 보드를 닫으며, Herdr 밖에서는 팀 상세를 엽니다), `←→` 다른 팀, `tab`/`shift+tab` 보기 전환, `s` 답장, `a` 다른 저장소의 팀까지 보기·현재 저장소만 보기, `esc` 닫기입니다. Herdr 안에서도 `tab`으로 팀 상세를 열 수 있습니다. Pi를 전체 화면 모드로 쓰면 보드 목록이나 팀 패널에서 팀을 클릭해 해당 pane으로 이동할 수도 있습니다. 자기 팀을 고르면 보드만 닫힙니다. 그 팀의 프로세스가 도는 pane을 찾지 못하면 안내만 띄우고 보드를 그대로 둡니다. 메인 팀은 pane 번호만 기록하고 workspace는 기록하지 않습니다. 메인 팀을 모르는 예전 pi-team이 기록된 workspace를 팀의 것으로 보고 닫지 않게 하기 위해서입니다. 처음에는 팀 패널과 같은 범위의 팀을 보여 줍니다. 자기 팀에는 `this session`이 붙습니다. 메인 팀도 Team 탭에서 같은 구성원 목록을 볼 수 있습니다. 자기 메인 팀의 Messages 탭에는 이 세션의 위임 내용과 구성원 보고가 먼저 나오고, 뒤에 우편함의 메시지 스레드가 이어집니다. 다른 메인 팀에는 메시지 스레드만 나옵니다. 메인 팀에는 Summary가 없으며 자기 메인 팀에는 `s`로 답장할 수 없습니다. 다른 팀을 선택하고 `s`를 누르면 보드 아래쪽에 입력란이 열리고 위쪽 화면은 그대로 보이므로, Summary의 결정 사항을 보면서 답할 수 있습니다(`PgUp`/`PgDn` 스크롤, `enter` 보내기, `esc` 취소). worktree 팀장이 자기 팀에 쓴 답장은 팀장에게 직접 한 말로 들어갑니다. 다른 팀에 쓴 답장은 그 팀장의 우편함으로 갑니다. |
| `/team panel [on\|off\|reset]` · `ctrl+shift+t` · `alt+t` | 팀 패널을 켜거나 끕니다. 패널이 떠 있어도 입력은 그대로 할 수 있습니다. `reset`은 패널을 원래 위치로 되돌립니다. |
| `/team send <주소> <내용>` | `lead@<team>`으로 다른 팀의 팀장에게 메시지를 보냅니다. 메인 모드를 켰거나 worktree 팀장이라면 구성원 키(예: `task-1`)로 자기 팀의 구성원에게도 보낼 수 있습니다. |
| `/team collect <team>` | 팀 요약을 메인 세션으로 가져옵니다. 모델은 실행하지 않습니다. |
| `/team close <team> [--confirm-lead] [--confirm-unmerged] [--keep-worktree]` | worktree 팀을 메인 세션에서 닫습니다. 메인 팀에는 사용할 수 없습니다. 팀장 pane에서 입력하면 메인 세션에서 실행하라는 안내가 나옵니다. worktree를 정리합니다. 병합되지 않은 branch는 지우지 않습니다. worktree의 `artifacts/`는 팀 archive(`teams/archive/<team>/artifacts/`)로 옮겨 남기고, 그 밖의 커밋하지 않은 변경이 있으면 닫지 않습니다. `--confirm-lead`는 팀장이 아직 떠 있을 때, `--keep-worktree`는 저장소 자체 절차로 worktree와 branch를 지우는 경우에 팀 기록과 `artifacts/`만 archive로 옮기고 worktree·branch·변경을 그대로 둡니다. 사용자가 요청하면 메인 모델도 `team_close` 도구로 닫을 수 있으며, 이때는 무엇이 지워지는지 보여 주는 확인 창에서 사용자가 승인해야 합니다. 확인 창 제목은 요청한 세션으로 시작합니다(예: `[main session sample-pane · example-project] Close team …`; 이름은 Herdr pane 별칭이고, Herdr 밖에서는 역할과 저장소만 나옵니다). 확인 창이 떠 있는 동안 세션이 끝나면(재시작, 업그레이드, 강제 종료) 닫기는 실행되지 않으며, 그 세션을 다시 열었을 때 「끝나지 않은 닫기 요청」을 팀 이름·시각과 함께 사용자와 메인 모델에게 알립니다. `/team` 하위 명령, 팀 ID, preset 이름과 close 옵션은 Tab으로 자동완성됩니다. |
| `/team resume <team>` | 프로세스가 끝난 팀장(잠자기, 충돌, 닫힌 pane)을 마지막 세션으로 다시 띄웁니다. 팀 pane이 셸 프롬프트에 있으면 그 pane에서 실행하고, 다른 프로세스가 돌고 있으면 실행할 명령만 보여 줍니다. 팀장은 `PI_TEAM_ROLE=lead`와 `PI_TEAM_ID`가 있어야 팀장으로 뜨므로, 팀 pane에서 그냥 `pi`로 세션을 재개하면 팀장이 아니라 일반 메인 세션이 됩니다. 이렇게 시작한 세션에는 경고가 뜹니다. |
| `/team cache` | 캐시 보존 설정과 최근 턴의 1시간 캐시 사용을 보여 줍니다(아래 「설치」의 캐시 설정 참고). |
| `/team clean [team] [--yes]` | worktree 팀을 연 채로 다시 만들 수 있는 빌드 산출물만 지웁니다. 메인 팀에는 사용할 수 없습니다. 대상은 Git이 무시하고 추적 파일이 없는 `build`, `.build`, `.dart_tool`, `DerivedData`, `Pods`, `node_modules`, `.gradle`, `.cxx`, `target`, `dist`, `.next`, `.turbo`, `.expo`, `.svelte-kit` 폴더입니다(깊이 4까지, `artifacts/` 제외). 목록과 크기를 보여 주고 확인을 받은 뒤 지웁니다. `config/app.env`처럼 무시되는 설정 파일은 건드리지 않습니다. 작업 중인 구성원이 있으면 거절합니다. 팀장 세션에서는 팀을 생략할 수 있습니다. |
| `/team main [<preset>\|off] [--default]` | 메인 모드를 켜거나 끄고, 인자가 없으면 상태를 보여 줍니다. `--default`는 이 호스트의 새 세션에 적용할 기본값을 저장하거나 지웁니다. 이 값은 preset 없이 `/team start`를 실행할 때의 기본 preset이기도 합니다. `main.json`의 캐시 설정은 그대로 둡니다. |
| `/team routes [--team <id>] [--text]` | 라우터 설정 화면을 엽니다. 역할마다 다음 요청이 갈 모델·effort(NEXT), 예비 후보(FALLBACK), 지금 실행 중인 구성원의 모델(RUNNING)을 보여 주고, 임시 조정한 역할은 주황색입니다. 팀장(`orchestrator`) 줄은 팀장 세션의 실제 모델이며, 다른 세션에서는 볼 수만 있습니다. `↑↓` 역할, `←→` effort 한 단계, `m` 모델 고르기(이 호스트에서 로그인된 모델만), `r` 역할 되돌리기, `R` 전체 되돌리기, `tab` 대상 전환(메인 모드와 팀들), `esc` 닫기입니다. 바꾼 값은 바로 저장되어 다음 요청부터 적용됩니다. 실행 중인 구성원은 다음 요청에서 새 모델로 옮깁니다(이때 프롬프트 캐시를 한 번 새로 씁니다). `--text`나 print 모드에서는 표를 출력합니다. |
| `/team effort <role\|all> <level\|reset> [--team <id>]` | 역할의 effort(thinking 수준)를 임시로 바꿉니다. preset 파일은 바꾸지 않으며 다음 요청부터 적용됩니다. 팀장 세션의 `orchestrator`와 메인 모드의 `orchestrator`는 그 세션의 thinking 수준 자체를 바꿉니다. 메인 세션에서 `--team`으로 팀장 effort를 바꿀 수는 없으며, 팀장 pane에서 바꿉니다. |
| `/team model <role\|all> <provider/model[:level] 또는 별칭[:level]\|reset> [--team <id>]` | 역할이 가장 먼저 시도할 모델을 임시로 지정합니다(예: `opus:high`). 원래 후보는 그 뒤의 예비로 남습니다. 메인 모드와 팀장 세션의 `orchestrator`는 그 세션의 모델을 바로 바꿉니다(`/model`과 같습니다). 메인 세션에서 `--team`으로 팀장 모델을 바꿀 수는 없습니다. |
| `/team preset use <preset>\|reset [--team <id>]` | 팀의 모든 역할을 다른 preset의 같은 역할 후보 모델로 보냅니다(예: advanced 팀을 mix 모델로). 팀의 preset, 구성원 이름, 역할의 도구·스킬·프롬프트는 그대로 두고, 역할별 모델·effort 임시 조정은 지웁니다. 새 preset에 없는 역할은 원래 모델을 씁니다. 실행 중인 구성원은 다음 요청부터 옮깁니다. `reset`은 팀 preset의 모델로 되돌립니다. 메인 모드에서는 `/team main <preset>`을 씁니다. |
| `/team preset show [preset]` · `/team alias show` | preset(설명, 후보별 로그인·cooldown 상태, 잘못된 preset의 이유)과 별칭을 보여 줍니다. |
| `/team decision <show\|cancel\|republish\|setup>` | 메인 모드 세션이나 팀장이 현재 결정 페이지를 확인·취소·재게시하거나 앞으로 게시할 페이지의 접근 방식을 설정합니다. 하위 명령은 Tab으로 자동완성됩니다. |

### 테스트 진행 상황

팀장이나 구성원이 `bash` 도구로 테스트를 실행하면 팀 패널, 상태판의 `NOW` 열, 편집창 위의 상태 줄, `team_peers`, Herdr의 `team_now`에 진행 상황이 표시됩니다. 메인 세션과 팀장은 메인 모드가 꺼져 있어도 자기 테스트의 진행 상황을 `test: …`로 볼 수 있습니다. 테스트가 끝나면 결과를 약 15초 동안, 또는 다음 도구를 실행하기 전까지 표시합니다.

`flutter test`와 `dart test`(`fvm` 포함), `pytest`, `cargo test`, Jest, Vitest, Gradle의 `test` 작업, `xcodebuild test`를 인식합니다. 도움말, 버전 확인, 테스트 목록 조회처럼 테스트를 실행하지 않는 명령은 추적하지 않습니다. 전체 테스트 수가 나오지 않으면 같은 저장소의 같은 폴더에서 같은 명령으로 성공한 마지막 실행의 건수를 `~`가 붙은 추정치로 표시합니다. 예를 들어 `pytest … | tail -3`은 `tail`에서 결과가 나올 때까지 경과 시간만 표시합니다. 끝까지 건수나 실패 여부를 알 수 없으면 성공으로 표시하지 않고 `finished`와 경과 시간만 보여 줍니다.

Flutter 3.10.0 이상 또는 `package:test` 1.11.0 이상을 쓰는 Dart 프로젝트에서는 파이프가 출력을 가려도 진행 상황을 읽을 수 있도록 저장소 밖에 임시 JSON 리포터 파일을 만듭니다. 지원 여부는 Flutter SDK나 FVM의 버전 설정, 또는 Dart 프로젝트가 실제로 참조하는 `package:test`에서 확인합니다. 버전이 낮거나 확인할 수 없으면 기존 출력만 읽습니다. `PI_TEAM_TEST_REPORTER=off`를 설정하면 파일 리포터를 추가하지 않습니다.

`--file-reporter`, JSON 콘솔 리포터(`--reporter json` 또는 `-r json`), `--machine`, 도움말 옵션이 있거나 여러 테스트 호출과 변수 치환 때문에 옵션을 넣을 위치를 확신할 수 없으면 명령을 바꾸지 않습니다. 추가한 옵션을 실행기가 거부하면 해당 실행을 실패로 표시하고, 같은 세션에서는 그 SDK나 프로젝트에 옵션을 다시 넣지 않습니다. 파일 리포터를 쓸 때 이전 테스트 건수가 없으면 불러온 파일 수를 표시합니다. 리포터는 기존 콘솔 출력과 종료 코드를 바꾸지 않으며 임시 파일은 도구가 끝날 때 지웁니다.

## 결정 페이지

메인 모드 세션이나 팀장에게 스크린샷이나 영상과 함께 선택지를 보여 달라고 하면, `team_decide`가 결정 페이지를 게시합니다. 각 카드에는 해당 결정의 설명과 자료, 선택지가 차례로 나옵니다. 모든 답변을 한 번에 제출하면 기다리던 세션이 선택한 값과 메모를 받아 자동으로 이어갑니다. 제출할 때 세션이 닫혀 있으면 같은 메인 세션이나 팀장을 다시 열었을 때 답변을 전달합니다.

기다리는 동안 상태 줄, 팀 패널과 보드에 `? needs you`와 페이지 URL이 표시되고, Herdr는 pane을 차단 상태로 표시합니다. `/team decision show`는 현재 URL을 보여 줍니다. `/team decision cancel`은 아직 제출되지 않은 결정을 취소하고, `/team decision republish`는 같은 링크의 서버를 다시 띄우거나 같은 slug로 외부 게시 명령을 다시 실행합니다. 한 세션에서 동시에 기다릴 수 있는 결정 페이지는 하나입니다. 사용자가 채팅으로 답했거나 페이지를 바꿔야 할 때는 모델도 `team_decide`에 `action: "cancel"`을 넘겨 자기 세션의 미응답 페이지를 취소할 수 있습니다. 취소한 뒤 새 페이지를 게시할 수 있습니다.

pi-team에 답변이 저장되지 않은 페이지는 게시 후 7일이 지나면 만료됩니다. 만료된 내장 페이지는 답변을 받지 않으며, pi-team은 만료된 외부 페이지의 답변을 더 이상 확인하지 않습니다. 외부 게시물은 게시 서비스에서 직접 삭제해야 합니다.

게시할 때는 `title`, `decisions` 배열, 본문에 사용한 `language` 태그(예: `ko`)를 넘깁니다. `intro`는 선택 사항입니다. 각 결정에는 `id`, `title`, `context`를 적고, 필요하면 `visuals`(`path`, `caption`)와 `note`(메모 칸 표시 여부)를 지정합니다. 결정마다 `options`(`value`, `label`, 선택 사항인 `detail`, `recommended`)를 주거나, 대신 `freeText: true`를 줍니다. 자료 경로는 작업 디렉터리 기준 상대 경로나 절대 경로를 쓸 수 있습니다. 게시하기 전에 사용자에게 보여 줘도 되는 파일인지 확인하세요.

### 내장 서버

설정이 없어도 `http://127.0.0.1:47831`에서 동작합니다. 이 주소는 pi-team을 실행 중인 컴퓨터에서만 열 수 있습니다. 서버는 첫 결정 페이지를 게시할 때 시작하며, 같은 데이터 디렉터리를 쓰는 여러 세션이 공유합니다. 제출을 기다리는 페이지가 없으면 약 30초 뒤 종료합니다. `bind`나 `port`를 바꾸려면 기존 페이지를 모두 끝내고 서버가 종료된 뒤 새 페이지를 게시하세요. 서버가 시작되지 않으면 데이터 디렉터리(기본값 `~/.pi/agent/teams/decision-pages/`)의 `daemon.log`를 확인하세요.

제어 포트 `127.0.0.1:47832`는 컴퓨터당 하나입니다. 다른 OS 계정이나 데이터 디렉터리는 같은 컴퓨터에서 내장 서버를 동시에 실행할 수 없습니다. Pi가 단일 실행 파일로 배포됐고 호환되는 `node`를 찾지 못하면, 서버는 Pi 프로세스 안에서 실행되며 그 Pi가 종료되면 함께 종료됩니다.

원격 설정 없이 대화형 세션에서 처음 게시할 때, Tailscale에 로그인되어 있으면 다른 기기에서 페이지를 열지 묻습니다. 사용자가 동의하면 내장 서버의 `127.0.0.1` 주소로 연결하는 **tailnet 전용** Tailscale Serve 규칙을 추가하고, 확인한 HTTPS 주소를 `~/.pi/agent/teams/main.json`의 `decisionPages.publicUrl`에 저장합니다. Funnel을 켜거나 인터넷에 공개하지 않습니다. Serve 설정이 실패하면 로컬 링크를 사용하고 재시도 방법과 수동 설정 명령을 안내합니다. Tailscale을 사용할 수 없으면 프로그램을 실행하고 로그인한 뒤 `/team decision setup`으로 다시 시도할 수 있습니다. 대화형 UI가 없거나 이미 원격 설정(`publicUrl`, 루프백이 아닌 `bind` 또는 외부 게시 서비스)이 있으면 묻지 않습니다.

첫 질문에서 이 컴퓨터에서만 열기를 선택해도 `main.json`은 바뀌지 않습니다. 선택한 결과와 수동 설정 안내 여부는 `~/.pi/agent/teams/decision-access.json`에 저장합니다. 나중에 묻기를 선택하면 다음 게시 때 다시 묻습니다. `/team decision setup`으로 다시 설정하거나 이후 링크를 로컬로 바꿀 수 있습니다. 이미 외부 게시 서비스를 사용하고 있다면 로컬 전환을 명시적으로 확인한 뒤 `decisionPages`에서 `publishCommand`와 `answersUrl`을 삭제합니다. pi-team이 추가한 Serve 규칙이 있으면 삭제할지 별도로 확인합니다. 규칙을 남기면 링크가 로컬로 바뀌어도 Tailscale의 포워딩은 유지됩니다.

직접 마련한 프록시나 터널을 쓰려면 `~/.pi/agent/teams/main.json`에 다음처럼 `decisionPages`를 추가하세요. pi-team은 링크를 만들 때 `publicUrl`을 사용합니다. `bind`는 IP 주소입니다. 프록시는 뒤에 붙는 `/<slug>/` 경로와 GET·POST 요청을 내장 서버에 전달해야 합니다. 링크를 아는 사람은 자료를 보거나 답변을 제출할 수 있으므로, 외부에 공개할 때는 프록시에서 접근을 제한하세요.

```json
{
  "decisionPages": {
    "bind": "127.0.0.1",
    "port": 47831,
    "publicUrl": "https://decisions.example.com/review"
  }
}
```

### 외부 게시 서비스

내장 서버 대신 외부 게시 서비스를 쓰려면 같은 `decisionPages`에 다음 두 키만 지정합니다. `publishCommand`는 실행 파일과 인자를 담은 배열입니다. pi-team은 셸을 거치지 않고 `{dir}`과 `{slug}`를 치환한 뒤 실행합니다. 명령은 디렉터리의 `index.html`과 자료를 게시하고, 끝에 `/`가 붙은 페이지 URL만 표준 출력으로 써야 합니다.

```json
{
  "decisionPages": {
    "publishCommand": ["publish-review", "--directory", "{dir}", "--slug", "{slug}"],
    "answersUrl": "https://decisions.example.com/review/{slug}/answers.json"
  }
}
```

외부 서비스는 폼의 `POST answers`를 받아 `answersUrl`에 JSON으로 제공해야 합니다. JSON에는 폼의 `_form` 값인 `page`, ISO 8601 시각 `saved_at`, 문자열 필드를 담은 `answers` 객체가 들어갑니다. 예를 들어 `answers`는 `{"q1":"A","q2":"직접 입력한 답변","q2_note":"선택 사항","note":"추가 의견"}`입니다. pi-team은 답변을 기다리는 동안에만 이 URL을 확인합니다.

## 설정 파일

- preset: pi-team에 들어 있는 `presets.default.json` 위에 `~/.pi/agent/teams/presets.json`, 그 위에 저장소별 `<repo>/.pi/teams/presets.json`을 겹칩니다(아래 「preset 구조」).
- 메인 모드와 팀 시작의 기본 preset: `~/.pi/agent/teams/main.json`의 `preset`(`/team main <preset> --default`로 만듭니다)
- 장기 실행 알림: 같은 파일의 `"checkpoint": { "cost": 20, "compactions": 5 }`가 기본값입니다. `cost`는 양의 유한한 달러 금액, `compactions`는 양의 정수입니다. 한쪽만 적으면 다른 쪽은 기본값을 사용합니다. `"checkpoint": false`로 끄며, 잘못된 값은 경고를 표시하고 알림을 끕니다. 새로 시작하거나 재개하는 구성원 세션부터 적용합니다.
- 별칭: `~/.pi/agent/teams/aliases.json`, 또는 `<repo>/.pi/teams/aliases.json`
- 시작 제외 목록: `~/.pi/agent/teams/start-ignore`, 또는 `<repo>/.pi/teams/start-ignore`(gitignore 문법)

### preset 구조

기본 preset은 저장소의 [`presets.default.json`](presets.default.json)에 있습니다. 파일은 세 부분으로 이루어집니다.

- **`models`:** 모델 별칭입니다. 예: `"opus": "anthropic/claude-opus-5-5"`, `"sol": "openai-codex/gpt-6.2-sol"`. 새 모델이 나오면 이 줄만 바꾸면 그 별칭을 쓰는 모든 preset에 반영됩니다.
- **`presets.base`:** 모든 역할(스킬, MCP, 프롬프트 등)을 한 번만 정의하는 추상 preset입니다. 역할의 `models`에는 실제 모델 대신 슬롯 이름(`@lead`, `@build`, `@deep`, `@scout`, `@vision`, `@write`, `@image`)을 적습니다.
- **나머지 preset:** `extends`로 상속하고, 슬롯(`slots`)과 바뀌는 역할(`roles`)만 적습니다. 역할에 `null`을 주면 그 역할을 뺍니다. 후보는 `별칭:사고수준`(예: `opus:high`)이나 `provider/model:사고수준`으로 적습니다.

| preset | 팀장(orchestrator) | 구성원 | 용도 |
|---|---|---|---|
| `mix` | opus:high → sol:xhigh | 구현은 Codex 우선(task와 구현 역할 sol:high → sonnet:high, scout luna → haiku), 설계·검토·문서는 Claude 우선(opus:high → sol:high) | 두 계정을 고루 쓸 때 |
| `advanced` | fable:high → opus:high | `mix`와 같음 | 더 강한 팀장이 필요할 때 |
| `claude` | opus:high | task와 구현 역할 sonnet:high → opus:high, 설계·검토 opus:high, scout haiku, image 역할 없음 | Claude 계정만 쓸 때 |
| `claude-advanced` | fable:xhigh → opus:xhigh | opus·sonnet, image 역할 없음 | Claude만 쓰면서 더 강한 팀이 필요할 때 |
| `codex` | sol:xhigh → astra:high | sol 중심(task와 구현 역할 sol:high → luna:high), luna 정찰 | Codex 계정만 쓸 때 |
| `codex-advanced` | astra:xhigh → sol:xhigh | astra 중심 | Codex만 쓰면서 더 강한 팀이 필요할 때 |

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

호스트나 저장소의 버전 2 설정에서 하위 층에 이미 있는 preset을 수정하면서, 그 preset과 상속받은 preset 어디에도 없는 구성원 역할을 추가하려면 한 줄짜리 `description`을 써야 합니다. 설명이 없으면 그 역할만 제외하고 나머지 변경 사항은 그대로 적용합니다. 새 이름으로 만든 preset이나 `"replace": true`로 통째로 대체한 preset은 설명이 없는 역할도 유지합니다. 기존 역할의 모델이나 스킬만 바꿀 때도 설명을 다시 쓸 필요가 없습니다. 제외된 역할의 파일 경로, preset 이름과 역할 이름은 `/team preset show`에 나옵니다. `/team start`, `/team delegate`, `/team preset use`도 해당 preset을 쓰면 경고를 표시합니다. 메인 모드에서는 같은 경고를 세션당 한 번 표시합니다. 제외된 역할에 위임을 요청하면, 메인 모드는 요청을 거부하고 해당 파일에 역할 설명을 추가하거나 역할을 삭제하라고 안내합니다.

`version`이 없는 예전 형식(`{ "<preset>": { "<role>": {...} } }`)도 읽지만, 그 preset은 같은 이름의 기본 preset을 통째로 대체합니다. 그래서 별칭 변경이 반영되지 않습니다. 잘못된 preset이 하나 있어도 그 preset만 빠지고 나머지는 동작하며, 이유는 `/team preset show`에 나옵니다.

팀을 시작할 때 preset의 첫 후보에 로그인되어 있지 않은 역할이 있으면 경고합니다. 예를 들어 Claude만 로그인된 호스트에서 `mix`를 고르면 이 경고가 나오며, 이때는 `claude` preset을 쓰는 편이 맞습니다.

### 메인 모드

`/team main <preset>`을 켜면 세션마다 메인 팀 하나를 만들고, 메인 세션이 그 팀을 이끕니다. 팀 기록을 다시 열어도 ID가 바뀌지 않으며 preset을 바꾸면 기존 기록을 갱신합니다.

- **모델 고정:** orchestrator 후보 가운데 로그인되어 있고 cooldown 중이 아닌 첫 실제 모델로 메인 모델을 바꾸고 사고 수준도 맞춥니다. virtual model이 아니므로 사고 수준 변경, pi의 캐시 데우기, prompt cache가 평소처럼 동작합니다.
- **진행 상태:** 메인 세션이 작업 중이면 `▶ working`, 구성원이 남아 있으면 `⏳ waiting on N`, 모두 끝나면 `✓ done`으로 표시합니다. 메인 세션이 `team_ask`로 결정을 요청하면 `? needs you`와 질문 요약이 팀 패널에 나타납니다. 전체 질문과 선택지는 답변에 표시되며, 사용자가 다음 메시지를 보내면 질문 상태가 해제됩니다. 상태 줄과 보드에서도 같은 상태를 볼 수 있습니다. Herdr에서는 메인 세션이 결정을 요청하면 pane이 차단 상태로 표시되고, 구성원을 기다리거나 작업이 끝나면 `team_now`에 상태가 표시됩니다. 결정을 요청할 때는 `request` 알림음이 울리고, 마지막 사용자 입력 이후에 구성원이 작업한 경우에만 완료 상태에서 `done` 알림음이 울립니다.
- **역할 위임:** 그 preset의 역할이 `pi-team.<role>` agent로 등록됩니다(예: `pi-team.task`, `pi-team.scout`). 메인 모델은 `subagent`로 이 agent에 위임하고, 자식은 `team/<preset>.<role>` 후보 순서대로 모델을 고릅니다. 파일을 쓰는 역할도 쓸 수 있습니다. 역할에 동시 실행 한도(`max`)가 있으면 메인 세션에서 실행 전에 확인하고, 넘으면 현재 실행 수와 한도를 알려 줍니다. 메인 팀에는 별도 worktree가 없으며, 구성원은 메인 세션이 지정한 위치에서 작업합니다.
- **실행 중인 메인 팀의 역할 변경:** 메인 모드는 턴을 시작하거나 구성원에게 위임하기 전에 preset을 다시 읽습니다. 역할을 추가하거나 제거하면 목록과 위임에 바로 반영되며, 기존 역할의 도구나 스킬, 프롬프트가 바뀌면 새 위임부터 바뀐 정의를 씁니다. `/reload`는 필요하지 않습니다. preset을 찾을 수 없거나 설정이 잘못되면 위임을 막고 이유를 알려 줍니다. 이미 실행 중인 구성원이나 별도 worktree에서 실행 중인 팀에는 이 변경이 적용되지 않습니다.
- **역할 스킬:** 메인 모드에서도 팀장과 마찬가지로 `team_role_skills`로 현재 preset에 있는 역할의 스킬을 잠시 불러올 수 있습니다. 메인 모드를 끄거나 다른 preset으로 전환하면 불러온 스킬을 내립니다.
- **우편함:** 메인 세션의 주소는 `lead@<메인 팀 ID>`입니다. `team_peers`에서 구성원 키를 찾고 `team_send`로 자기 구성원이나 다른 팀장에게 보냅니다. 본문은 UTF-8 기준 4,096바이트까지 보낼 수 있습니다. 더 긴 내용은 파일에 저장하고 본문이나 `refs`로 경로를 보냅니다. `team_inbox`가 있는 세션에서는 받은 메시지의 ID를 복사해 `replyTo`에 넣습니다. 받은 메시지는 대화에 자동으로 들어오므로 메인 세션에는 `team_inbox`나 `team_wait`가 없습니다. 메인 모드를 끄면 발신 주소는 `main`으로 돌아갑니다. worktree 팀장이 `lead@*`로 방송해도 메인 팀에는 전달되지 않으며, 정확한 주소로 보낸 메시지는 메인 모드가 켜져 있을 때만 받습니다. 메인 세션이 종료됐거나 메인 모드를 껐다면 우편을 저장하지 않고 발신자에게 알립니다. 실행 중 `Esc`를 눌러도 받은 편지는 사라지지 않습니다. 대기열에서 빠진 편지는 새 턴을 시작하지 않고 대화에 추가합니다.
- **실패 시 확인:** 메인 모델의 요청이 재시도 뒤에도 실패하면, 다음 orchestrator 후보로 바꿀지 묻습니다. 바꾸면 prompt cache를 잃어 다음 요청에서 대화 전체를 다시 보낸다는 점도 함께 알립니다. 사용 한도·속도 제한·과부하·인증 오류는 cooldown에 기록되어 팀에도 반영됩니다.
- **세션 단위:** 설정은 세션에 저장되어 다시 열어도 유지됩니다. 메인 모드를 꺼도 팀 기록은 남습니다. `/team main <preset> --default`는 이 호스트의 새 세션에 자동으로 적용하며, `--model`로 시작한 세션에는 적용하지 않습니다.
- **표시와 정리:** 메인 팀의 제목은 `main team · <세션 이름>`입니다. 세션 이름에는 Herdr pane의 별칭을 쓰고, 별칭을 읽을 수 없거나 Herdr 밖에서 실행하면 작업 폴더 이름을 씁니다. 세션을 다시 시작하면 별칭을 다시 읽습니다. 패널과 보드에서는 제목 아래에 작업 폴더 이름, 현재 Git 브랜치, preset을 한 줄로 표시합니다. 브랜치가 없으면 해당 항목을 생략합니다. 메인 팀에는 별도 worktree나 병합 절차가 없고 `/team close`, `/team clean`, `/team resume`을 쓸 수 없습니다. 새 메인 세션이 시작되면 팀장과 구성원이 모두 종료된 다른 메인 팀을 정리합니다. 구성원 기록과 우편이 모두 없는 팀은 바로 지우고, 그 밖의 팀은 마지막 팀장 또는 구성원 기록이 14일을 넘겼을 때 지웁니다. 실행 통계는 지우지 않습니다.
- **팀 전용 agent 차단:** `pi-team.<preset>-<role>` 형태의 agent는 팀 안에서만 실행되므로 메인 세션에서 호출하면 막고 `pi-team.<role>`을 안내합니다.
- **팀장 모델 비노출:** 메인 세션의 `/model` 목록에는 `team/<preset>.orchestrator`가 나오지 않습니다. virtual model을 메인 모델로 쓰면 사고 수준이 무시되고 캐시 데우기가 꺼지며, 일반 서브에이전트가 모델을 찾지 못하기 때문입니다.

### 역할 설정

역할마다 `models`(fallback 순서, 슬롯 이름 가능) 외에 다음 속성을 쓸 수 있습니다.

| 속성 | 뜻 |
|---|---|
| `description` | 한 줄 설명. 팀장이 역할을 고를 때 보는 목록과 agent 설명에 들어갑니다. |
| `skills` | 팀원에게 줄 스킬 이름을 나열합니다. 스킬은 프로젝트, pi-team의 `role-skills/`, 또는 `~/.agents/skills`처럼 pi가 검색하는 위치에 있어야 합니다. 저장소의 `.pi/teams/presets.json`에서 `.omp/skills`, `.pi/skills`, `.agents/skills`에 둔 스킬을 `skills`, `optionalSkills`, `core`에 지정하면 해당 역할에만 기본으로 제시합니다. 기본·호스트 preset의 지정만으로는 다른 역할에서 저장소 스킬을 숨기지 않습니다. 저장소 preset에서 어떤 역할에도 지정하지 않은 스킬은 모든 역할에 기본으로 제시합니다. 호스트의 `~/.agents/skills` 또는 Pi 사용자 디렉터리의 `skills`를 가리키는 경로는 저장소 스킬로 보지 않습니다. 이름이 같으면 프로젝트, pi-team 역할 스킬, 호스트 스킬 순서로 선택합니다. 스킬 검색에는 pi의 `settings.json`에 등록한 스킬 경로도 포함됩니다. 상대 경로는 프로젝트 설정이면 프로젝트의 `.pi`에서, 사용자 설정이면 pi 사용자 디렉터리에서 해석합니다. |
| `optionalSkills` | 팀원에게 줄 선택 스킬 이름을 나열합니다. `skills`와 같은 이름 형식을 쓰지만, 검색할 수 없거나 모델 호출이 비활성화된 스킬은 팀원의 목록과 `team_skills`의 기본 목록에서 뺍니다. 같은 이름을 `skills`에도 넣으면 필수 스킬로 남습니다. |
| `core` | 핵심 스킬의 본문 전체를 구성원 프롬프트에 처음부터 넣습니다. 본문이 매 턴 실리므로 역할의 기본 작업 방식을 정하는 스킬만 넣습니다. 기본 preset에서 `animator`는 `opentoonz-native-animation`을, `modeler`는 `blender-core`와 `model-delivery-checks`를, `video-editor`는 `video-edit-process`를 핵심 스킬로 씁니다. 찾지 못한 이름은 일반 `skills`처럼 목록에 실립니다. |
| `mcp` | 팀원 전용 MCP 서버 이름 목록. `blender`와 `rea`가 있습니다. |
| `tools`, `extensions`, `readOnly`, `max`, `prompt` | 도구 목록, 팀원 전용 확장, 읽기 전용 여부, 동시 실행 상한, 추가 프롬프트 |

```json
"modeler": {
  "models": ["@deep"],
  "description": "3D work in its own headless Blender",
  "core": ["blender-core", "model-delivery-checks"],
  "skills": ["blender-hardsurface-modeling", "blender-retopology-uv", "blender-asset-qa", "reference-to-3d"],
  "mcp": ["blender"]
}
```

위 예시는 `modeler` 스킬 목록을 줄여서 직접 설정하는 방법을 보여 줍니다. 기본 preset은 핵심 스킬 외에 Blender 묶음에 포함된 나머지 스킬 27개, `forma-hard-surface`, `character-modeling-process`, `mech-modeling-process`, `environment-shot-stages`와 호스트의 `reference-to-3d`를 스킬 목록에 넣습니다.

#### 역할 전용 스킬 (`role-skills/`)

pi-team은 `opentoonz-native-animation`, `model-delivery-checks`, `forma-hard-surface`, `character-modeling-process`, `mech-modeling-process`, `environment-shot-stages`, `video-edit-process`, `motion-vocabulary`, `game-randomness`, `game-hud-feedback`와 함께 [EL4CTEO/blender-skills](https://github.com/EL4CTEO/blender-skills)의 스킬 28개를 배포합니다. 이 묶음은 2026년 11월 27일의 커밋 `ab601e2`에서 가져왔으며, 스크립트와 참고 문서까지 수정 없이 포함합니다. [MIT 라이선스](role-skills/blender-skills/LICENSE)를 따르며 Blender 5.2 이상이 필요합니다. 업데이트할 때는 [출처 및 갱신 안내](role-skills/blender-skills/PROVENANCE.md)에 따라 새 커밋에서 `skills/`와 `LICENSE`를 다시 가져와 교체합니다.

역할 전용 스킬은 팀원의 `skillPath`로 전달되며 메인 세션과 팀장의 기본 스킬 목록에는 들어가지 않습니다. 메인 모드와 팀장은 `team_role_skills`로 자기 세션에 필요한 역할의 스킬만 잠시 불러올 수 있습니다. 팀장은 `team_skills`로 검색한 스킬을 필요한 팀원에게 따로 줄 수도 있습니다.

팀장 프롬프트의 역할 목록에는 역할마다 `description`이 붙고, 그 아래에 자주 쓰는 역할을 언제 부를지 정한 안내가 이어집니다. 이 안내는 그 preset에 있는 역할만 다룹니다.
- scout: 첫 위임 전과, 코드·문서·로그의 사실로 결정되는 질문이 생길 때마다 부릅니다. `경로:줄` 근거를 받아 일하며, 명령을 실행하지 못하므로 빌드·테스트·git 이력은 task나 qa-tester에게 맡깁니다.
- task: 구현, 디버깅, 수정을 맡습니다. 설명이 더 잘 맞는 전문 역할이 있으면 그 역할에 맡깁니다.
- reviewer: 구성원이 코드를 바꾼 뒤, 사용자에게 완료를 보고하기 전에 부릅니다.
- qa-tester: 웹 UI를 브라우저에서 실행하고 확인할 때 부릅니다.
- 기본 preset에서 `flutter-designer`는 화면 디자인과 시안을 제안하고, 구현과 기기 실행은 `mobile-dev`에게 넘깁니다. `mobile-dev`는 승인한 디자인을 구현합니다. 호스트나 프로젝트의 preset에서 역할 설명을 따로 지정하면 그 설명을 우선합니다.
- mobile-dev와 qa-tester는 기본 preset에서 `herdr-agent-messenger` 스킬을 받습니다. 기기는 HAM의 `device claim` 명령이 종료 코드 `0`을 반환하고 점유를 승인했다고 표시한 뒤에만 사용합니다. 사용을 마치면 `device release <kind> <device>`로 해당 기기만 해제합니다. 인자 없이 실행하면 팀장이나 다른 구성원이 점유한 기기까지 해제할 수 있습니다. 같은 패널의 구성원 두 명이 같은 기기를 점유하려 할 때 HAM이 한 명만 승인하는지는 확인하지 않았습니다.
- vision: 스크린샷과 디자인 이미지를 판독할 때 부릅니다.
- art-reviewer: 아트, 합성, 모션 산출물(렌더, 스프라이트, 애니메이션 클립)을 완료로 보고하기 전에 부릅니다. 산출물, 기준 자료, 수용 기준을 넘기고, 모션이면 전 프레임 스트립과 정상 속도 클립도 넘깁니다. 읽기 전용이며 명령을 실행하지 못하므로, 영상은 프레임 이미지로 받아야 합니다.

팀장과 메인 모드에서 영상에 들어갈 소재 제작과 최종 편집은 다음과 같이 나눕니다.

| 역할 | 맡는 작업 |
|---|---|
| `animator` | OpenToonz에서 2D 애니메이션을 만듭니다. |
| `motion-designer` | UI의 애니메이션과 전환을 설계하고 다듬습니다. |
| `modeler` | Blender에서 모델링, 재질, UV, 리깅, 애니메이션, 3D 렌더와 내보내기를 맡습니다. |
| `video-editor` | 카메라·화면 녹화와 다른 역할의 산출물을 완성 영상으로 편집합니다. 음성을 전사하고, 대본을 기준으로 컷을 정리하고, 오디오와 자막을 다듬습니다. 세로 숏폼 제작, 인코딩, 게시 전 검사도 맡습니다. |

모든 기본 preset에서 `motion-designer`, `ui-designer`, `flutter-designer`, `frontend-dev`, `mobile-dev`, `game-dev`는 [`motion-vocabulary`](role-skills/motion-vocabulary/SKILL.md)를 `skills` 목록으로 받습니다. 핵심 스킬이 아니므로 모션을 설계하거나 바꿀 때 읽습니다. 어떤 모션을 어떤 값으로 적용했는지, 사용자가 무엇을 느끼고 예상하도록 설계했는지, 모션 줄이기 설정에서는 어떻게 동작하는지 표에 적어 보고합니다.

`game-dev`는 모든 기본 preset에서 [`game-randomness`](role-skills/game-randomness/SKILL.md)를 핵심 스킬이 아닌 `skills` 목록으로 받습니다. 치명타나 아이템 드롭처럼 확률이 개입하는 기능을 추가하거나 변경할 때 읽습니다. 원하는 플레이 경험에 맞춰 분포를 고르고, 시드를 고정한 시뮬레이션에서 독립 추첨과 비교한 뒤 실제 성공률과 연속 성공·실패 기록을 보고합니다.

`game-dev`는 모든 기본 preset에서 [`game-hud-feedback`](role-skills/game-hud-feedback/SKILL.md)도 핵심 스킬이 아닌 `skills` 목록으로 받습니다. 현재 값을 즉시 표시하면서 직전에 줄어든 양을 잠시 남기는 고스트 게이지 패턴을 다룹니다. 연속 공격, 큰 피해, 회복, 사망 시의 동작을 프레임 스트립과 정상 속도 영상으로 확인합니다.

`video-editor`는 모든 기본 preset에서 `@deep` 슬롯을 쓰고, [핵심 편집 절차](role-skills/video-edit-process/SKILL.md)와 필수 스킬 `fluent-korean`을 받습니다. `optionalSkills`에 지정한 `shorts`는 설치되어 있고 모델이 호출할 수 있을 때만 목록에 추가합니다. 없어도 핵심 절차로 편집할 수 있습니다. MCP는 사용하지 않습니다.

##### `modeler`의 3D 작업 절차

`modeler`는 구성원마다 전용 헤드리스 Blender를 사용합니다. `blender-core`에서 작업에 맞는 스킬과 스크립트를 찾고, 메시를 작업한 뒤에는 `blender-asset-qa`로 검사합니다. 납품 전에는 `model-delivery-checks`에 따라 내보낸 컬렉션의 삼각형 수와 누락된 이미지 파일을 확인합니다. GLB를 다시 불러 크기와 삼각형 수를 비교하고 필수 확장도 보고합니다. 기준 이미지에서 에셋을 재현할 때는 호스트에 설치된 `reference-to-3d`와 관련 스킬을 쓸 수 있습니다.

다음 두 절차는 핵심 스킬이 아니라 `skills` 목록에 있으므로 작업에 해당할 때 읽습니다.

- [`character-modeling-process`](role-skills/character-modeling-process/SKILL.md): 그림이나 캐릭터 설정 문서를 바탕으로 캐릭터나 마스코트를 만들고, 외형을 검증하거나 리깅과 반복 애니메이션을 작업할 때 씁니다.
- [`mech-modeling-process`](role-skills/mech-modeling-process/SKILL.md): 관절이 있는 하드서피스 기계나 메카를 만들고, 부품이 맞물리는지, 틈이 충분한지, 의도한 범위로 움직이는지 확인할 때 씁니다.
- [`environment-shot-stages`](role-skills/environment-shot-stages/SKILL.md): 골목, 거리, 방 같은 환경 장면을 밤·비·안개 같은 분위기까지 만들 때 씁니다. 형태(클레이) → 단색 → 텍스처 → 셰이딩 → 조명 → 안개 → 날씨 → 후처리의 여덟 단계로 쌓고, 단계마다 같은 카메라로 렌더를 남겨 단계별 분해 이미지로 보여 줍니다.

캐릭터처럼 생긴 메카를 만들 때는 외형과 캐릭터를 알아볼 수 있게 하는 특징에 캐릭터 절차를 적용하고, 부품의 결합과 동작에 기계 절차를 적용합니다.

외부 도구를 금지하지 않은 작업에서는 기어, 키, 축, 베어링, 가드, 구멍을 낸 판 같은 부품을 `forma-hard-surface`에 따라 [Forma](https://github.com/wrong-nebula/forma)(`forma-3d@0.4.5`)로 만들고 Blender에서 마무리할 수 있습니다. Forma는 GPL-3.0-or-later이므로 저장소에 포함하지 않고 외부 명령으로만 실행합니다.

팀원 전용 MCP 서버는 팀원이 처음 도구를 호출할 때 시작하고, 팀원 세션이 끝날 때 프로세스 그룹째 종료합니다(SIGTERM, 5초 뒤 SIGKILL). 도구를 쓰지 않는 팀원은 서버를 띄우지 않으며, 도구 정의는 `~/.cache/pi-team/mcp/<이름>-tools.json`에 캐시합니다.

`mcp: ["blender"]`인 팀원은 첫 Blender 호출 때 자기 전용 헤드리스 Blender와 [mcp-for-blender](https://github.com/ahujasid/mcp-for-blender) 서버를 빈 포트로 띄우고, 끝날 때 함께 종료합니다. mcp-for-blender 릴리스는 pi-team이 확인한 버전으로 고정되어 있습니다(`blender-mcp/launch.py`의 `DEFAULT_RELEASE`). pi-team이 addon의 내부 서버를 직접 띄우기 때문에 새 릴리스가 그 내부를 바꾸면 호출이 응답하지 않을 수 있어서입니다. 다른 릴리스를 쓰려면 환경 변수 `PI_TEAM_BLENDER_MCP`로 지정합니다. 저장하지 않은 장면을 잃지 않도록 유휴 종료는 하지 않습니다. 메인 세션과 팀장은 Blender를 띄우지 않으며, 여러 팀원이 동시에 각자의 Blender를 쓸 수 있습니다. 서버 도구는 `mcp__blender__execute_blender_code`, `get_scene_info`, `look`, `search_assets`, `import_asset`, `get_addon_status` 이름으로 등록됩니다. 필요한 것은 PATH의 `blender`(macOS는 `/Applications/Blender.app`도 찾음), `uv`(`uvx`), `python3`입니다. mcp-for-blender는 시작할 때마다 최신판을 받고, 서버와 Blender 애드온은 같은 판을 씁니다. Blender 출력은 `~/.cache/pi-team/blender-mcp/`에 남습니다.

`mcp: ["rea"]`인 팀원은 [REA](https://github.com/morluto/rea)(`rea mcp`)를 씁니다. REA 도구는 260개가 넘고 정의가 수 MB이므로, 팀원에게는 중계 도구 세 개만 등록합니다. `rea_tools`는 이름과 설명으로 도구를 검색하고, `rea_tool_schema`는 한 도구의 입력 스키마를 보여 주며, `rea_call`은 도구 하나를 실행합니다. REA는 첫 호출 때 시작하고, 10분 동안 호출이 없으면 종료한 뒤 다음 호출 때 다시 시작합니다(열었던 대상은 닫히며, 결과에 재시작 안내가 붙습니다). 유휴 시간은 `PI_TEAM_REA_IDLE_MINUTES`로 바꾸고, `0`이면 유휴 종료를 끕니다. 호출 하나의 제한 시간은 1시간입니다. 필요한 것은 `rea`(`brew install rea`)이고, 네이티브 디컴파일에는 Ghidra와 JDK 25 이상이 필요합니다. 확장은 `GHIDRA_INSTALL_DIR`가 없으면 Homebrew(`opt/ghidra/libexec`)와 `/opt/ghidra`, `/usr/share/ghidra`에서 Ghidra를 찾고, `JAVA_HOME`이 25 미만이면 Homebrew `openjdk*`, `/Library/Java/JavaVirtualMachines`, `/usr/lib/jvm`에서 가장 새 JDK 25 이상을 골라 넘깁니다. Ghidra JVM은 REA가 종료할 때 함께 정리됩니다.

### 사용량을 줄이는 기본 동작

팀은 같은 문맥을 턴마다 다시 읽기 때문에, 사용량은 대부분 캐시 읽기와 캐시 재작성에서 나옵니다. pi-team은 다음을 기본으로 적용합니다.

- **프롬프트 캐시 보존:** 팀장은 `PI_CACHE_RETENTION=long`(1시간)으로 실행됩니다. Anthropic의 기본 캐시는 5분이라, 구성원을 기다리느라 5분 넘게 쉰 팀장은 깨어날 때마다 문맥 전체를 다시 썼습니다. 팀장은 실제 모델로 돌므로 pi의 유휴 캐시 데우기도 동작하며, 데우기는 캐시 수명에 맞춰 1시간 가까이 되었을 때 일어납니다. 구성원은 `PI_SUBAGENT_CACHE_RETENTION=short`(5분)로 실행됩니다. 구성원은 5분 넘게 쉬는 일이 드물어, 1시간 캐시의 쓰기 할증(입력 단가의 2배, 5분은 1.25배)이 아끼는 재기록보다 컸습니다(구성원 세션 105개 기준 할증 약 5.2M, 절약 약 2.2M 입력 토큰 상당). 기기 시험이나 긴 빌드처럼 오래 기다리는 구성원이 많으면 `PI_SUBAGENT_CACHE_RETENTION=long`을 지정합니다. 두 값 모두 이미 지정되어 있으면 그 값을 씁니다.
- **Herdr 복원 세션:** 재부팅이나 Herdr 서버 재시작 뒤 Herdr는 pane을 `pi --session <file>`로만 복원합니다. 그래서 팀장 세션이 팀 설정 없이 일반 세션으로 뜹니다(팀 우편, 팀장 프롬프트, 팀장 압축, 1시간 캐시가 모두 빠짐). pi-team은 이런 세션이 시작되면 그 프로세스의 캐시 보존을 팀장과 같게 맞추고, 팀장으로 다시 시작할지 묻습니다. 승인하면 pi가 종료된 뒤 같은 pane에서 팀 설정으로 같은 세션을 다시 엽니다.
- **구성원이 받는 것(세 층):** 구성원은 다음을 받습니다.
  - **프로젝트 규칙:** 저장소의 `AGENTS.md`와 사용자 전역 `~/.pi/agent/AGENTS.md`를 항상 전체로 받습니다(pi-subagents의 `inheritProjectContext`·`inheritGlobalContext`). pi-subagents의 직접 정의 agent는 기본으로 이 파일들을 받지 않아서, 예전 구성원은 저장소 규칙을 하나도 모른 채 코드를 고쳤습니다. 크기가 커도 빼지 않으므로, AGENTS.md가 크면 구성원의 매 턴에 그만큼 실립니다(캐시 읽기). 사용자 승인이나 위임이 필요한 규칙은 구성원이 직접 하지 않고 보고합니다.
  - **역할 지식:** 핵심 스킬(`core`)은 본문이 처음부터 프롬프트에 있습니다. 목록 스킬은 구성원이 첫 명령·수정 전에 골라야 합니다. 목록의 스킬 하나를 `read`로 끝까지 읽거나(`offset`·`limit`을 준 부분 읽기는 세지 않습니다), `skill_skip`으로 맞는 스킬이 없는 이유를 선언하기 전에는 `bash`·`edit`·`write`·MCP 같은 도구 호출이 거절됩니다. `read`·`grep`·`find`·`ls`와 팀 우편은 열려 있으며, 읽기만 하는 역할에는 적용되지 않습니다. 선언한 이유는 실행 기록과 회고에 남습니다. 저장소 설정은 필요 없습니다. 스킬 선택은 읽은 내용이 문맥에 남아 있는 동안만 유효합니다. 문맥이 압축되어 스킬 읽기가 요약으로 바뀌면(요약에는 스킬 이름만 남습니다) 다음 명령·수정이 다시 거절되고, 구성원은 지금 단계에 필요한 스킬을 다시 끝까지 읽습니다. 스킬을 끝까지 읽으면 읽기 결과 끝에 그 스킬 폴더의 다른 문서(`references/` 등) 목록이 붙어, SKILL.md가 가리키는 문서를 이어서 읽게 합니다. 따르는 스킬이 요구하는 절차와 문서는 지시문의 제한 시간보다 우선합니다. 시간이 모자라면 구성원은 절차를 건너뛰지 않고 작업 범위를 줄여 남은 일을 보고하며, 부분만 읽거나 건너뛴 스킬·문서를 보고의 Checks에 적습니다. 실행 기록은 `limit`·`offset`을 준 스킬 읽기와 `wc`·`grep`·`head` 같은 셸 접근을 부분 읽기로 따로 남기고, `/team stats <role>`의 읽힘 횟수에는 끝까지 읽은 경우만 셉니다. 기록은 스킬을 읽을 때마다 저장되므로 실행 중인 구성원의 읽기도 보입니다. 한 명령으로 여러 스킬을 열면 각각 기록하고, 스킬 폴더 안의 문서를 읽은 것도 따로 기록합니다. 회고 초안은 스킬을 끝까지 읽었지만 그 폴더의 문서는 하나도 끝까지 읽지 않은 경우를 「opened none of the skill's own documents」로 표시합니다(필요한 문서가 없는 과제도 있으므로 확인 신호입니다). 회고 초안은 부분으로만 읽은 스킬을 「read only partly」로 표시합니다. 보고의 Checks에 이름이 적힌 목록 스킬 가운데 끝까지 읽거나 스크립트를 실행한 기록이 없는 것은 「report names skills with no whole read or script run on record」로 표시합니다. 보고가 「해당 없음」으로 이름만 든 경우에도 표시되므로, 판정이 아니라 확인하라는 신호입니다.
  - **과제:** 팀장이나 메인의 지시문입니다. 구성원이 프로젝트 규칙을 직접 받으므로 지시문에 규칙을 옮겨 적지 않습니다.
  - 규칙이 서로 어긋나면 프로젝트 규칙, 저장소 스킬, 일반 스킬 순으로 따릅니다. 메인 모드 구성원(`pi-team.<role>`)도 같습니다.
- **팀장 스킬 제한:** 팀장은 `--no-skills`로 실행되고 `fluent-korean`, `herdr-agent-messenger`, `pi-subagents`와 저장소 자체 스킬만 받습니다. 전체 스킬 목록은 매 요청에 4만 자 넘게 실렸습니다. orchestrator 역할에 `skills`를 지정하면 그 목록을 쓰고, `["*"]`이면 모든 스킬을 줍니다. `team_role_skills`는 이 기본 제한을 바꾸지 않고, 지정한 역할의 스킬만 현재 세션에 덧붙입니다.
- **팀장 모델:** 팀장은 메인 모드처럼 실제 모델로 실행됩니다. 처음 시작할 때 orchestrator 후보 가운데 로그인되어 있고 cooldown 중이 아닌 첫 모델과 그 사고 수준을 골라 세션 기록(`pi-team-lead-model`)에 남깁니다. 재개한 세션은 마지막으로 쓰던 모델(사용자가 `/model`로 바꾼 모델 포함)을 그대로 씁니다. 요청이 재시도 뒤에도 실패하면 자동으로 바꾸지 않고, 다음 후보로 바꿀지 사용자에게 묻습니다. 바꾸면 prompt cache를 잃기 때문입니다. 예전 코드로 만든 팀(가상 모델 `team/<preset>.orchestrator`로 돌던 팀장)은 재개할 때 같은 방식으로 실제 모델을 고릅니다. 구성원은 지금처럼 역할별 가상 모델로 fallback 체인을 따릅니다.
- **팀장 문맥 관리:** 팀장은 메인 모드처럼 작은 일은 직접 하고 나머지는 맡깁니다. 이미 아는 파일 한두 개를 읽거나 몇 줄을 고치는 일은 직접 합니다. 구성원의 설명이나 스킬이 다루는 분야(Blender, Flutter, Android·Kotlin, iOS·Swift, 웹 UI, 브라우저 검증, 이미지, 보안, 역공학 등)의 일은 그 구성원에게 맡깁니다. 빌드, 테스트, 기기·시뮬레이터 실행, 브라우저 캡처, 긴 로그는 명령 하나라도 항상 맡깁니다. 직접 하던 일이 파일 서너 개를 넘게 읽게 되거나 같은 문제를 세 번째 고치게 되면, 알아낸 내용을 지시문에 담아 구성원에게 넘깁니다. 같은 파일을 이어서 다루는 후속 작업은 새 구성원 대신 이전 구성원을 재개(`subagent` action `resume`)하게 합니다. 재개는 `async`로 띄운 구성원에서 동작하며, 실행 ID는 `status`나 `children.list`로 확인합니다.
- **오래 걸리는 작업의 알림:** 팀장과 메인 세션은 도구가 오래 실행 중이거나 새 출력이 없다는 `needs attention` 알림만 받으면, 상태가 불확실할 때 한 번 확인합니다. 실행이 실제로 멈췄거나 실패한 경우에만 개입하거나 사용자에게 알립니다.
- **팀장 자동 압축:** 팀장 문맥이 40만 토큰을 넘으면 압축합니다. 작업 도중에도 도구 결과가 나온 턴이 끝날 때마다 판단하고, 다음 요청 전에 요약을 써서 진행 중인 작업을 끊지 않습니다. 응답을 마치고 쉴 때도 한 번 더 판단합니다. pi 자체 압축은 컨텍스트 창 끝(1M 모델이면 약 98만 토큰)에서야 동작하고, 예전 pi-team은 쉴 때만 판단해서 팀장 문맥이 45만 토큰까지 커졌습니다. 압축한 뒤에도 문맥이 임계값을 넘으면 임계값의 4분의 1만큼 더 쌓일 때까지 다시 압축하지 않습니다. 임계값은 `PI_TEAM_LEAD_COMPACT_TOKENS`로 바꾸고, `0`이면 끕니다. 컨텍스트 창이 이보다 작으면 창의 80%가 임계값입니다. TUI 세션의 자동 handoff 확장(예: 창의 40%에서 새 세션)을 함께 쓰면, 팀장에서는 pi-team 압축이 먼저 돌도록 handoff 임계값을 팀장 압축 임계값보다 높게 둡니다. 1M 창 팀장의 압축(40만)은 40% handoff(40만)와 같은 지점이므로 handoff를 그보다 높게 두어야 하고, 27.2만 창(Codex 등)에서는 압축이 창의 80%(약 21.7만)에서 돌아 40% handoff(약 10.9만)가 먼저 걸립니다. 기본값을 40만으로 둔 근거는 1시간 캐시입니다. 팀장은 큰 문맥을 매 턴 다시 읽어도 턴당 비용이 작고(20만에서 약 $0.036, 10만 늘 때마다 약 $0.018), 압축은 한 번에 요약과 캐시 재기록으로 $3~5가 들며 세부를 잃습니다. 20만에서는 30~60분마다 압축했고 요약이 앞 요약을 이어받아 계속 커졌습니다(2026-11-27 실측). 구성원은 5분 캐시라 비율 0.2(1M 창에서 20만)를 그대로 씁니다.
- **구성원 자동 압축:** 구성원도 도구 결과가 나온 턴이 끝날 때 문맥이 실행 중인 모델 컨텍스트 창의 20%를 넘으면 압축합니다. 1M 모델이면 팀장과 같은 20만이고, 27.2만 모델은 약 5.4만, 50만 모델은 10만입니다. 비율은 `PI_TEAM_MEMBER_COMPACT_RATIO`로 바꾸고, `0`이면 끕니다. 구성원은 run이 끝나면 종료하므로 쉴 때 압축은 하지 않습니다.
- **압축 실패에 대한 안전장치:** 턴 사이 압축은 run을 잠시 붙잡으므로, 요약 요청이 실패하거나 사용자가 중단하거나 제한 시간(`PI_TEAM_COMPACT_TIMEOUT_MS`, 기본 3분)을 넘기면 압축을 건너뛰고 전체 문맥으로 그대로 이어 갑니다. 두 번 연속 실패하면 그 세션에서는 턴 사이 압축을 끕니다.
- **팀원 실행과 후속 작업:** 워크트리 팀장은 `workflow`를 넘기지 않고 `subagent({ agent: "pi-team.<preset>-<role>", task: "…" })`로 구성원 한 명을 실행합니다. 구성원이 실행 중이면 메일로 연락하고, 끝난 실행을 이어 가려면 실행 ID로 `resume`을 호출합니다. ID를 모르면 `subagent({ action: "status" })`로 현재 세션의 실행 목록을 확인합니다.
- **팀장 직접 작업 경고:** 팀장이 10분 안에 `bash`, `read`, `edit`, `write`, `grep`, `find`, `ls`를 10번 이상 직접 실행하면, 작은 일을 넘어섰으니 구성원에게 넘기라는 메시지를 팀장에게 끼워 넣습니다(steer). 같은 메시지가 화면에도 보입니다. 경고는 30분에 한 번까지입니다. `team_*`, `subagent`, `lesson_*` 같은 조율 도구와 SKILL.md 읽기는 세지 않습니다. 구성원 보고와 팀 상태 파일을 읽거나, HAM을 실행하거나, `git commit`·`git merge` 같은 Git 조율 작업을 하는 것도 제외합니다. `git status`·`git diff`·`git log`와 짧게 끝난 단일 `node --test <파일>`은 인수 확인으로 분류합니다. 테스트 모음과 오래 걸리는 테스트는 구성원에게 맡깁니다. 횟수는 `PI_TEAM_LEAD_DIRECT_WARN`으로 바꾸고, `0`이면 끕니다. 팀장이 직접 실행한 도구 호출은 그때마다 팀장 문맥 전체를 다시 읽습니다. 예를 들어 25만 토큰 문맥으로 bash를 247번 실행한 팀장은 이 비용이 팀장 비용의 78%였습니다.
- **팀장 프롬프트 갱신:** 팀장 프롬프트(`lead-prompt.md`)는 팀장이 시작할 때마다 지금 코드의 지침으로 다시 씁니다. pi는 확장을 불러온 뒤에 `--append-system-prompt` 파일을 읽으므로, 예전에 만든 팀도 팀장을 다시 띄우기만 하면 새 지침을 받습니다. 내용이 바뀌었으면 시작할 때 알림을 띄웁니다.
- **간결한 `team_peers`:** 팀장과 실행 중인 구성원의 키, 역할, 상태, 모델과 현재 도구를 반환합니다. 맡은 작업(`task`)과 현재 단계(`step`)가 있으면 함께 반환하고, 현재 단계가 시작된 뒤 흐른 시간을 초 단위(`stepFor`)로 알려 줍니다. 끝난 구성원은 키, 상태, 맡았던 작업만 반환합니다.
- **구성원 읽기 규칙:** 큰 파일은 범위를 정해 읽고, 이미 읽은 파일과 이미지는 바뀌지 않았으면 다시 읽지 않게 합니다.

### 디스크와 오래 방치된 팀

- **크기 표시:** `/team board`의 팀 카드에 worktree 크기와 그 가운데 다시 만들 수 있는 산출물 크기를 보여 줍니다. `du`는 큰 트리에서 몇 초가 걸리므로 백그라운드에서 계산해 `teams/<team>/disk.json`에 10분 동안 캐시하고, 2초마다 갱신하는 패널에는 넣지 않습니다. 산출물이 1G를 넘으면 `/team clean`을 안내합니다.
- **방치 경고:** 팀장이 24시간(`PI_TEAM_STALE_HOURS`) 넘게 꺼져 있는 열린 팀은 메인 세션을 시작할 때 한 번 알립니다. 패널과 board는 「lead offline 2d」처럼 꺼진 시간을 보여 주고, 하루가 넘으면 빨간색으로 표시합니다.
- **산출물 위치:** 팀장과 구성원은 메모, 캡처, 증거를 팀 worktree의 `artifacts/`에 둡니다. 인계 문서가 메인 checkout 같은 바깥 폴더를 지정해도 원본은 `artifacts/`에 두고 끝날 때 복사합니다. 바깥 폴더는 팀이 도는 동안 정리될 수 있기 때문입니다. `/team close`는 `artifacts/`를 archive로 옮깁니다.

### 착수 점검과 지시문 양식

팀장은 첫 위임 전에 목표를 점검합니다. 결과물, 범위와 범위 밖, 완료 기준, 제약, 모르는 점을 짧게 정리합니다. 모르는 점 가운데 답에 따라 만들 것이 달라지거나 재작업이 생길 수 있는 것은 사용자에게 묻습니다. 질문은 3개 이하이고, 문자 선택지와 추천 기본값을 붙입니다. 나머지는 기본값을 가정하고 그 가정을 밝힌 뒤 진행합니다. 저장소를 보면 풀리는 질문은 scout에게 맡깁니다. 목표에 이미 이 내용이 있으면 점검은 건너뜁니다.

메인 세션과 팀장은 위임할 때마다 지시문에서 사용자가 말하지 않은 조건을 골라냅니다. 면 수나 용량 같은 한도, 합격 지표, 방식과 스타일, 도구, 넓히거나 좁힌 범위가 여기에 들어갑니다. 그런 조건은 빼거나 사용자에게 묻고, 다시 하기 쉬운 일에 한해 가정으로 밝힌 뒤 진행합니다. 비교할 이전 작업이 있으면 그 작업의 조건을 먼저 확인해 맞춥니다. 결과가 나쁘면 구성원이나 스킬, 모델의 한계라고 결론 내리기 전에 이 조건들을 먼저 점검합니다. 모델러는 지시문에 삼각형 한도가 없으면 한도를 지어내지 않고, 형태와 윤곽선이 깨끗해 보이는 데 필요한 만큼 쓴 뒤 개수를 보고합니다.

구성원에게 주는 지시문은 Goal, Background(사용자 원문 포함), Read first, Do, Do not(쓰기 범위), Done when(완료 기준과 확인 방법), Limits(제한 시간, 중간 기록, 산출물은 작업 트리의 `artifacts/`), Report 순서의 제목을 따릅니다. 역할에 따라 조사는 질문과 `경로:줄` 근거, 검토는 P0~P2와 판정, 산출물은 경로를 더합니다. 구성원은 제한 시간 안에 보고를 남깁니다. 완료 알림에 핵심 내용이 남도록, 맨 앞의 요약에는 결과나 판정 한두 문장과 남은 문제를 1,500자보다 훨씬 짧게 적습니다. 이어서 Result, Checks(실행한 것과 실행하지 않은 것), Open issues 순서로 보고합니다. 파일을 바꿀 수 있는 역할은 요약에도 변경 파일과 산출물 경로를 적고, 보고 끝에 Changed files와 Artifacts 항목을 붙입니다. 읽기 전용 역할에는 두 항목이 필수가 아닙니다. 해당 사항이 없으면 `none`이라고 적습니다. 필요한 세부 내용을 덧붙이고, 반복되는 내용은 요약을 가리킵니다.

팀장과 메인 세션이 pi-team 역할을 직접 호출할 때 `output`에 상대 경로를 넘기면, pi-team이 호출 세션의 작업 디렉터리를 기준으로 절대 경로로 바꿉니다. 읽기 전용 역할이 파일을 쓰지 않으면 pi-subagents가 최종 답변을 저장합니다. 메인 세션의 `tasks`·`chain`에서는 호출 전체의 `output`을 같은 방식으로 바꾸고, pi-subagents가 그 경로를 기준으로 구성원별 파일을 저장합니다. 워크플로 스크립트에서 개별 구성원의 저장 위치를 지정하려면 절대 경로를 넘겨야 합니다. 스크립트 안의 상대 경로는 pi-subagents의 관리 산출물 경로를 따릅니다. pi-team은 하위 호출의 `subagent_launch`에서 이미 결정된 저장 경로를 볼 수 있지만 바꿀 수는 없습니다.

### 실행 기록과 스킬 판단

pi-team은 팀장과 구성원이 실행될 때마다 `~/.pi/agent/teams/stats/<팀>-<키>-<세션>.json`에 기록을 남깁니다. 기록에는 역할, 작업 첫 줄, 모델, 턴 수, 토큰과 비용, 최대 문맥, 도구별 호출 수(SKILL.md 읽기 제외), 목록에 실린 스킬과 그 글자 수, 실제로 읽은 스킬(몇 번째 턴에 몇 자)이 들어갑니다. `/team stats orchestrator`는 팀장의 실행당 직접 작업 수도 보여 줍니다. 팀을 닫아도 기록은 남으므로, 역할과 스킬 구성을 그때그때 짐작하지 않고 쌓인 사용 기록으로 판단할 수 있습니다.

팀원 통계에는 스킬이 목록에 실린 출처(`role`, `optional`, `repository` 등)와 전문·부분·참조 문서 읽기를 구분해 저장합니다. 한 팀에서 구성원 5명 이상에게 제시됐지만 아무도 읽지 않은 저장소 스킬은 회고에 표시하고, 저장소 preset에 필요한 역할을 지정하도록 권합니다.

구성원이 실행 중에 비용 $20 또는 문맥 압축 5회에 처음 도달하면 현재 비용, 턴 수, 압축 횟수와 마지막으로 확인한 산출물 또는 중간 보고 이후 경과 시간을 팀장에게 메일로 보냅니다. 시간은 확인한 경우에만 표시합니다. 어느 기준이든 다음 단계($40 또는 10회, $80 또는 20회 등)에 도달하면 다시 보내되, 같은 단계는 한 번만 알립니다. 팀장은 중간 결과를 요청한 뒤 다음 단계를 결정합니다. 알림 자체는 구성원을 멈추거나 다시 시작하지 않으며, 보낸 알림은 통계와 회고에 남습니다.

`/team stats <role>`과 회고에는 팀원이 실행한 스킬 스크립트도 `scripts run: blender-asset-qa/qa_check.py ×2` 형식으로 표시합니다. Bash 명령이나 MCP 코드에서 확인할 수 있는 실행 시도를 세며, 스크립트의 성공 여부까지 뜻하지는 않습니다. `SKILL.md`를 끝까지 읽거나 스크립트를 실행하면 그 스킬을 사용한 것으로 봅니다. `/team stats`는 기록을 다음과 같이 분류하며, 채택과 제외를 판단할 때는 같은 역할의 실행이 5회 이상 필요합니다.

- **adopted:** 목록에 실린 실행의 절반 이상에서 사용한 스킬입니다.
- **retire candidates:** 5회 이상 목록에 실렸지만 한 번도 사용하지 않은 스킬입니다. 매 턴 설명만 차지하므로 역할에서 빼는 것을 검토합니다.
- **assign candidates:** 목록에 없는데 구성원이 직접 읽거나 스크립트를 실행한 스킬입니다. 역할에 넣는 것을 검토합니다.

presets는 자동으로 바꾸지 않습니다. 결과를 보고 사용자가 고칩니다.

팀장은 `team_route` 도구로 `/team routes`와 같은 일을 합니다. `show`로 역할별 다음 모델·예비 후보·실행 중인 구성원을 보고(preset 파일을 읽지 않습니다), `model`·`effort`로 역할 하나나 전체를, `preset`으로 다른 preset의 모델 배치를 구성원 역할에 적용합니다(팀장은 자기 모델을 유지합니다). `orchestrator`의 `model`·`effort`는 팀장 세션의 모델과 사고 수준을 직접 바꿉니다. 사용자가 요청한 변경은 사용자 원문을 `approval`로 넘겨야 하며, pi-team은 그 문구가 팀장 세션의 사용자 메시지나 메인 세션이 보낸 우편에 실제로 있는지 확인합니다. 승인 없이 팀장 판단만으로는 역할의 effort를 낮추거나, 그 역할의 후보 안에 있는 모델을 같거나 낮은 effort로 앞에 두는 것만 할 수 있습니다. preset 적용과 되돌리기는 항상 승인이 필요합니다. 변경은 사용자에게 한 줄 알림으로 보이고, 누가 어떤 근거로 바꿨는지 팀 ledger에 남아 `summary.md`의 「Routing changes」에 실립니다. 사용자가 `/team routes`·`/team model`·`/team effort`·`/team preset`으로 바꾼 것도 같이 기록됩니다.

팀장은 `team_skills` 도구로 설치된 스킬을 검색합니다. pi-team의 스킬 목록에는 사용자와 프로젝트 `settings.json`의 `skills`에 적힌 파일과 디렉터리 경로도 포함됩니다. Pi와 달리 pi-team의 목록에는 `!pattern`, `-path` 제외 규칙이나 `+path` 재포함 규칙을 적용하지 않으며, 프로젝트 설정을 읽을 때 Pi의 프로젝트 신뢰 여부도 확인하지 않습니다. 따라서 Pi에서 비활성화한 스킬도 목록에 나올 수 있습니다. 검색 결과에는 스킬 크기와 해당 역할에서 과거에 그 스킬을 읽은 비율이 함께 나옵니다. 필요한 구성원 한 명에게만 `subagent`의 `skill` 옵션으로 스킬을 더해 줍니다. 이 목록은 역할의 기본 스킬을 대체하므로 기본 스킬도 함께 넘깁니다. 팀 실행 중에는 새 스킬을 설치하지 않습니다. 새 스킬은 `npx skills find <키워드>`로 찾아 사용자 승인 뒤 `npx skills add`로 설치합니다.

팀장과 메인 모드는 `team_role_skills`의 `load <role>`로 자기 세션에 역할 스킬을 불러오고, `unload <role>`로 내리며, `list`로 불러온 역할과 크기를 확인합니다. `load` 결과에는 핵심 스킬(`core`)의 본문 전체와 사용할 수 있는 목록 스킬(`skills`, `optionalSkills`)의 이름·설명·절대 경로가 들어 있습니다. 바로 이어서 본문을 참고하거나 필요한 파일을 `read`로 열 수 있습니다. Blender MCP나 OpenToonz 같은 역할 도구는 함께 불러오지 않으므로, 해당 역할의 실제 작업은 계속 구성원에게 맡깁니다.

불러온 역할은 `/reload`나 같은 세션 재개 뒤에도 유지되며, `/tree`로 이동하면 선택한 대화 갈래에 맞춰 복원됩니다. 자기 팀의 패널 카드와 세션이 살아 있는 팀의 상태판 Team 화면에는 `skills: modeler · animator`처럼 표시됩니다.

역할 스킬을 불러와도 기본 스킬 목록이나 프롬프트 앞부분은 바뀌지 않습니다. 도구 결과가 문맥에 남아 있는 동안에는 같은 내용을 프롬프트에 다시 넣지 않습니다. 문맥 압축으로 결과가 빠지면, 아직 불러온 상태인 역할에 한해 pi가 역할별 섹션을 시스템 메시지로 덧붙입니다. 대화 도중 시스템 메시지를 지원하는 모델에서는 이때도 프롬프트 앞부분의 캐시를 쓸 수 있습니다. 스킬을 내리면 더 이상 그 역할의 스킬을 적용하지 않습니다. 이미 도구 결과로 받거나 `read`로 읽은 본문은 다음 압축까지 문맥에 남을 수 있지만, 이후 다시 넣지 않습니다.

### 팀 회고

구성원 기록에는 지시문에서 빠진 제목과 최종 보고에서 빠진 항목이 남습니다. `목표`, `작업 범위`, `완료 조건` 같은 한국어 제목도 인정합니다. 파일 경로만 안내하는 지시문은 파일을 열지 않고 「미확인(파일 참조)」으로 기록합니다. 일반 지시문에 양식 제목이 하나도 없으면 「양식 밖」으로 셉니다.

보고는 제목이나 순서가 달라도 결과나 판정, 확인한 사항, 남은 문제, 변경 파일, 산출물을 각각 밝혔으면 양식에 맞는 것으로 봅니다. 파일을 바꾸지 않는 역할은 결과, 확인한 사항, 남은 문제만 적으면 됩니다. `검사`, `확인 결과`, `미해결 문제`, `바뀐 파일`처럼 뜻이 같은 한국어 제목도 인정합니다. 올바른 형식의 `acceptance-report` 블록은 해당 항목의 근거로 삼되, 실패한 검사와 실행하지 않은 검사, 충족하지 못한 조건은 따로 표시합니다. 최종 응답에 보고 내용이 거의 없는 실행은 「보고 없음」으로 셉니다.

팀장이 `team_report`를 status `done`으로 호출하면 pi-team은 모델 토큰을 쓰지 않고 회고 초안을 만들어 팀 디렉터리의 `retro.md`에 저장합니다. 팀을 닫을 때도 최종 기록으로 다시 씁니다. 신호가 하나라도 있으면 팀장에게 초안 전문과 검토 안내를 돌려줍니다. 신호가 없으면 초안의 저장 경로와 신호가 없다는 사실을 한 줄로 알리고, 검토는 요청하지 않습니다. 어느 경우든 기존 팀 닫기 안내를 함께 돌려줍니다. `/team stats retro <team>`에서는 초안 전문을, `/team retro`에서는 저장된 워크트리 초안의 요약과 신호를 볼 수 있습니다. 메인 모드는 지정한 날짜의 현지 자정부터 조회 시각까지 시작된 구성원 실행을 팀과 역할별로 집계합니다. 저장된 진행 중 기록을 포함하되 팀장 비용은 제외합니다. 재개한 실행은 원래 시작 시각을 사용하며, 비용과 턴 수는 기간에 맞춰 자르지 않고 기록에 저장된 누적값을 사용합니다.

초안에는 구성원별 턴, 문맥, 비용, 읽은 스킬, 실행한 스크립트와 다음 신호가 담깁니다.

- 같은 역할을 여러 번 새로 띄웠는지(재개는 제외합니다). 모든 역할에서, 앞 실행이 끝난 뒤 새로 띄운 실행이 앞 실행과 공통으로 읽은 파일 수가 더 적게 읽은 실행의 파일 수(중복 제외)의 50% 이상일 때만 표시합니다. 서로 다른 기기나 작업 트리에서 동시에 돈 같은 역할의 구성원, 읽은 파일 기록이 없는 예전 기록은 표시하지 않습니다.
- 역할의 평균 비용이 다른 팀에 기록된 같은 역할의 평균 비용보다 2배 이상인지
- 한 번도 사용하지 않은 스킬이 목록에 많이 실려 있는지
- 보고 없이 끝난 구성원과, 그 지시문에 Limits가 있었는지
- 양식 밖의 지시문과 보고 수
- 역할에 없는 스킬을 구성원이 읽거나 그 스크립트를 실행했는지
- 팀장이 직접 실행했거나 직접 작업이 섞인 도구 호출이 20번 이상인지(도구별 횟수와 최대 문맥). 직접 작업 가운데 빌드와 테스트 횟수를 보여 주고, 인수 확인, 조율, 여러 활동이 섞인 셸 호출은 따로 표시합니다. 구성원 보고 읽기, 팀 상태 파일 조회, HAM, Git 조율은 직접 작업에 포함하지 않습니다. 작업 디렉터리 이동이나 출력 자르기가 붙어도 다른 활동이 없다면 조율로 셉니다. 예전 기록에 HAM과 Git의 합계만 남아 있으면 그대로 표시합니다.
- 프로세스, 시각, 구성원의 메모·로그·산출물만 조회한 셸 호출은 회고의 직접 작업 집계에서만 뺍니다. 소스 코드를 읽거나 검색한 호출은 직접 작업으로 셉니다. 실시간 경고에는 조회 호출도 포함합니다. 한 실행에서 조회 호출이 10번 이상이면 구성원의 완료 알림을 기다리거나 상태를 한 번만 확인하라는 신호를 회고에 표시합니다.

검토 안내를 받은 팀장은 초안을 보고, 앞으로의 팀 구성이나 지시 방식을 바꿔야 할 패턴만 autolearn 교훈으로 남깁니다(주제 `team-roles` 또는 저장소의 `proj-` 주제). 설치된 스킬로 채울 수 없는 지식이 부족했다면 `npx skills find`로 후보를 찾아 요약에 적고, 설치는 하지 않습니다.

## pi-team 개선 루프

팀장에게 “12월 5일 이후 팀 활동을 `team-retro-review` 스킬로 검토해서 `/tmp/pi-team-review.md`에 써 줘”라고 요청하면 됩니다. 팀장은 `task`나 `tech-writer`에게 검토를 맡길 수 있습니다. 검토자는 이후 커밋으로 해결된 문제를 구분하고, 해결되지 않은 문제를 근거와 함께 중요도순으로 제시합니다. 검토 중에는 코드와 팀 데이터를 바꾸지 않습니다.

이 호스트의 JSON을 표준 출력으로 받으려면 `/tmp`에서 다음 명령을 실행합니다. 여러 호스트를 함께 보려면 `--json` 대신 `--hosts`를 쓰고 출력된 경로에서 합본을 읽습니다. 대화형 Pi에서 `--json`을 쓰면 JSON을 임시 파일에 저장하고 경로를 표시합니다.

```sh
cd /tmp
env -u PI_SUBAGENT_CHILD pi --offline --no-session -p '/team retro --since 2026-12-05 --json' </dev/null
```

JSON에는 스키마 버전과 호스트, 집계 기간, 워크트리 초안에 저장된 신호와 같은 시점까지 현재 코드로 다시 계산한 신호가 담깁니다. 메인 모드 구성원 활동과 역할별 비용·턴·압축, 비용이 큰 실행, 체크포인트, 도구 오류, 지시문·보고서 형식, 스킬을 제시한 출처와 전문·부분·참조 문서 읽기, 같은 역할의 순차 실행에서 겹친 파일 읽기도 집계합니다. 초안은 저장 시각, 실행 통계는 최신 통계에 기록된 전체 실행(기간 경계를 걸치는 실행도 포함), 세션 요약은 기간 안의 이벤트 시각을 기준으로 합니다. 기준이 다른 비용은 합치지 않습니다. 자세한 목록은 기본 10개, `--all`은 최대 100개까지 표시하며, 신호와 오류 사례는 별도의 상한을 적용합니다. 생략한 항목은 `omitted`로 표시합니다.

`--hosts`는 항상 이 호스트를 포함합니다. 원격 호스트를 추가하려면 `~/.pi/agent/teams/main.json`에 `"retroHosts": ["review-box", "reviewer@other-box"]`처럼 SSH 접속 대상만 적습니다. 포트나 옵션은 SSH 설정에서 지정합니다. 각 호스트에 Pi와 이 버전의 pi-team을 설치해야 합니다. 원격 명령은 `/bin/sh`를 통해 `/tmp`에서 실행합니다. 기존 `PATH` 앞에 `~/.pi/agent/bin`, `~/.local/bin`, `~/bin`을 추가해 `pi`를 찾습니다. 키 인증과 호스트 키 등록은 미리 마쳐야 합니다. 접속·실행에 실패하거나 잘못된 보고서를 반환한 호스트는 실패 이유만 남기고, 나머지 결과는 저장합니다. 원격 조회에도 시작한 호스트의 집계 기간을 적용합니다. 호스트당 제한 시간은 기본 180초입니다. 기록이 많아서 시간 안에 읽지 못하면 기간을 줄이거나, 명령을 실행하는 호스트에서 `PI_TEAM_RETRO_SSH_TIMEOUT_MS`를 1,000~3,600,000밀리초 범위로 설정하세요.

세션 원본은 각 호스트에 남습니다. 호스트 사이에는 비용과 분류 등 요약, 저장된 회고 신호, 근거를 찾을 세션 경로와 줄 번호만 오갑니다. 경로에는 계정명이나 프로젝트 이름이 포함될 수 있으므로 합본을 공유하기 전에 확인하세요.

Herdr 사이드바에 팀 정보를 보이려면 `~/.config/herdr/config.toml`에 토큰 줄을 추가하고 `herdr server reload-config`를 실행합니다.

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "agent"],
  [{ token = "$team", fg = "#d4c090", bold = true }],
  [{ token = "$team_now", fg = "#9ca3b0" }],
]

[ui.sidebar.spaces]
rows = [["state_icon", "workspace"], ["branch", "git_status"], [{ token = "$team_now", fg = "#9ca3b0" }]]
```

자세한 형식은 [`docs/DESIGN.md`](docs/DESIGN.md)를 참고하세요.

## 개발

```sh
npm install        # 타입 검사용 devDependencies(pi 1.6.0 패키지 사본, TypeScript)
npm run typecheck
```

pi가 제공하는 패키지(`@earendil-works/*`, `typebox`)는 `peerDependencies`로 선언합니다. `devDependencies`의 사본은 타입 검사와 LSP에만 쓰이며, pi는 실행할 때 자기 사본을 연결합니다.

## 라이선스

MIT
