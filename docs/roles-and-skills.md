# 역할과 스킬

이 문서는 pi-team이 배포하는 역할 전용 스킬, 역할을 고르는 기준, 3D·영상 역할의 작업 절차, 팀원 전용 MCP 서버와 읽기 전용 검토 도구를 설명합니다. 역할 속성(`skills`, `optionalSkills`, `core`, `mcp` 등)은 [설치와 설정](configuration.md#역할-설정)에 있습니다. [README로 돌아가기](../README.md)

## 역할 전용 스킬 (`role-skills/`)

pi-team은 `opentoonz-native-animation`, `model-delivery-checks`, `forma-hard-surface`, `character-modeling-process`, `mech-modeling-process`, `environment-shot-stages`, `cinematic-camera-move`, `video-edit-process`, `motion-vocabulary`, `game-randomness`, `game-hud-feedback`, `pixel-art-procedure`와 함께 [EL4CTEO/blender-skills](https://github.com/EL4CTEO/blender-skills)의 스킬 28개를 배포합니다. 이 묶음은 2026년 11월 27일의 커밋 `ab601e2`에서 가져왔으며, 스크립트와 참고 문서까지 수정 없이 포함합니다. [MIT 라이선스](../role-skills/blender-skills/LICENSE)를 따르며 Blender 5.2 이상이 필요합니다. 업데이트할 때는 [출처 및 갱신 안내](../role-skills/blender-skills/PROVENANCE.md)에 따라 새 커밋에서 `skills/`와 `LICENSE`를 다시 가져와 교체합니다.

기준 이미지에서 에셋을 재현하는 `cc-blender` 묶음에는 [RobLe3/cc-blender-skill](https://github.com/RobLe3/cc-blender-skill)의 스킬 21개가 들어 있습니다. [MIT 라이선스](../role-skills/cc-blender/LICENSE)를 따릅니다. 가져온 커밋과 pi-team에 맞게 바꾼 내용은 [출처 및 갱신 안내](../role-skills/cc-blender/PROVENANCE.md)에 기록했습니다.

역할 전용 스킬은 팀원의 `skillPath`로 전달되며 메인 세션과 팀장의 기본 스킬 목록에는 들어가지 않습니다. 메인 모드와 팀장은 `team_role_skills`로 자기 세션에 필요한 역할의 스킬만 잠시 불러올 수 있습니다. 팀장은 `team_skills`로 검색한 스킬을 필요한 팀원에게 따로 줄 수도 있습니다.

## 위임과 보고

메인 모드와 워크트리 팀장은 배포, 사용량이나 로그 분석, 빌드 검사, 여러 호스트에서의 스크립트 실행처럼 여러 명령이 필요한 일을 `task`나 해당 전문 역할에 맡깁니다. 명령의 원본 출력 대신 결과를 받습니다. 빠르게 끝나는 일은 직접 해도 됩니다. 워크트리 팀장이 빌드나 테스트를 위임하는 기존 규칙도 그대로 적용합니다.

위임한 단계가 여럿 이어지면 중간 결과는 다음 단계에 쓰고, 모든 단계가 끝난 뒤 구성원의 보고를 모아 사용자에게 한 번 보고합니다. 실패하거나 막혔을 때, 사용자의 결정이나 승인이 필요할 때, 또는 사용자가 초안에 피드백을 주며 작업할 때는 바로 보고합니다.

텍스트 파일을 쓸 수 있는 구성원은 결과와 검증 근거(실행한 검사와 실행하지 않은 검사), 남은 문제, 변경 파일과 산출물을 상세 보고서에 적습니다. 지시문이 보고서 경로를 지정하지 않았다면 저장소 쓰기 범위와 별도로 허용된 `~/.cache/pi-team/reports/`에 파일을 만듭니다. 읽기 전용 구성원은 이 폴더에 서로 다른 이름으로 노트와 상세 보고서를 씁니다. 단계마다 기존 노트를 읽고 새 기록을 추가한 전체 내용을 `write`로 저장합니다. 저장소를 쓸 수 있는 구성원의 보고서를 워크트리 팀과 함께 보관하려면 지시문에 `artifacts/` 아래 경로를 지정합니다. 보고서를 저장했으면 최종 답변에는 결과, 다음 단계에 필요한 사실이나 질문, `Full report: <절대 경로>`만 간단히 적습니다. 보고서를 저장하지 못했으면 최종 답변의 앞에 1,500자보다 훨씬 짧은 요약을 쓰고, 이어서 상세 보고를 간결하게 적습니다. 검토 판정과 모든 P0·P1 지적 사항, 필수 `acceptance-report` 블록은 보고서를 파일에 쓴 경우에도 최종 답변에 남깁니다.

## 역할을 고르는 기준

팀장 프롬프트의 역할 목록에는 역할마다 `description`이 붙고, 그 아래에 자주 쓰는 역할을 언제 부를지 정한 안내가 이어집니다. 이 안내는 그 preset에 있는 역할만 다룹니다.
- scout: 첫 위임 전과, 코드·문서·로그의 사실로 결정되는 질문이 생길 때마다 부릅니다. `경로:줄` 근거를 받아 일하며, 명령을 실행하지 못하므로 빌드·테스트·git 이력은 task나 qa-tester에게 맡깁니다.
- task: 구현, 디버깅, 수정을 맡습니다. 설명이 더 잘 맞는 전문 역할이 있으면 그 역할에 맡깁니다.
- reviewer: 구성원이 코드를 바꾼 뒤, 사용자에게 완료를 보고하기 전에 부릅니다. 총평보다 판정과 근거를 먼저 제시합니다. P0·P1마다 줄을 지목했는지, 실패 경로를 따라갔는지, 실행으로 재현했는지 밝힙니다. 실행으로 확인하지 못한 지적은 미증명으로 표시하고 이유를 적습니다. 변경이 안전하다는 근거가 되는 핵심 사실도 하나 찾아 가능하면 실행으로 확인합니다.
- tech-writer: 문서를 쓰거나 편집한 뒤에는 다듬을 구절과 이유를 먼저 짚습니다. 그 구절만 수정하고, 원문과 대조해 사실과 검증 범위, 필수 형식이 그대로인지 확인합니다. 고칠 곳이 없으면 그대로 둡니다.
- qa-tester: 웹 UI를 브라우저에서 실행하고 확인할 때 부릅니다.
- 기본 preset에서 `flutter-designer`는 화면 디자인과 시안을 제안하고, 구현과 기기 실행은 `mobile-dev`에게 넘깁니다. `mobile-dev`는 승인한 디자인을 구현합니다. 호스트나 프로젝트의 preset에서 역할 설명을 따로 지정하면 그 설명을 우선합니다.
- `ui-designer`와 `flutter-designer`는 새로 쓰거나 수정한 화면 문구만 검토합니다. 문구가 화면의 실제 상태, 가능한 동작과 조건을 정확히 반영하는지 확인하고, 승인된 문구와 접근성 이름, 문자열 키는 바꾸지 않습니다.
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

모든 기본 preset에서 `motion-designer`, `ui-designer`, `flutter-designer`, `frontend-dev`, `mobile-dev`, `game-dev`는 [`motion-vocabulary`](../role-skills/motion-vocabulary/SKILL.md)를 `skills` 목록으로 받습니다. 핵심 스킬이 아니므로 모션을 설계하거나 바꿀 때 읽습니다. 어떤 모션을 어떤 값으로 적용했는지, 사용자가 무엇을 느끼고 예상하도록 설계했는지, 모션 줄이기 설정에서는 어떻게 동작하는지 표에 적어 보고합니다.

`game-dev`는 모든 기본 preset에서 [`game-randomness`](../role-skills/game-randomness/SKILL.md)를 핵심 스킬이 아닌 `skills` 목록으로 받습니다. 치명타나 아이템 드롭처럼 확률이 개입하는 기능을 추가하거나 변경할 때 읽습니다. 원하는 플레이 경험에 맞춰 분포를 고르고, 시드를 고정한 시뮬레이션에서 독립 추첨과 비교한 뒤 실제 성공률과 연속 성공·실패 기록을 보고합니다.

`game-dev`는 모든 기본 preset에서 [`game-hud-feedback`](../role-skills/game-hud-feedback/SKILL.md)도 핵심 스킬이 아닌 `skills` 목록으로 받습니다. 현재 값을 즉시 표시하면서 직전에 줄어든 양을 잠시 남기는 고스트 게이지 패턴을 다룹니다. 연속 공격, 큰 피해, 회복, 사망 시의 동작을 프레임 스트립과 정상 속도 영상으로 확인합니다.

게임 구현은 `game-dev`에 맡기고, 게임 설계 문서(GDD), 프로토타입, 핵심 루프, 밸런스, 플레이어 동기, 플레이테스트 계획은 구현에 참여하지 않은 새 `ux-reviewer`가 평가합니다. 두 역할의 `optionalSkills`에 지정한 `experience-engine`은 호스트에 별도로 설치하는 외부 스킬입니다. 설치되어 있고 모델이 호출할 수 있을 때만 각 역할의 목록에 표시되며, `ux-reviewer`는 설계를 평가할 때 이 스킬을 골라 쓸 수 있습니다. 저장소에는 스킬 이름만 등록하며 사본을 포함하지 않습니다. 설치하려면 다음 명령을 실행합니다.

```sh
npx skills add Justin-sky/experience-engine-skill -g -s experience-engine
```

[`pixel-art-procedure`](../role-skills/pixel-art-procedure/SKILL.md)는 기본 preset의 `game-dev`, `animator`, `image`에 핵심 스킬이 아닌 `skills` 항목으로 등록됩니다. `image`가 없는 `claude` 계열에서는 앞의 두 역할만 받습니다. 사용자가 픽셀 아트를 요청했을 때만 읽습니다. 작업 전에 셀 크기, 피벗과 발 기준선, 알파, 프레임 순서와 표시 시간, 실제 표시 배율을 정하고, 기존 엔진과 아틀라스 형식을 유지한 채 같은 카메라와 재생 시점에서 결과를 확인합니다.

`video-editor`는 모든 기본 preset에서 `@deep` 슬롯을 쓰고, [핵심 편집 절차](../role-skills/video-edit-process/SKILL.md)와 필수 스킬 `fluent-korean`을 받습니다. `optionalSkills`에 지정한 `shorts`는 설치되어 있고 모델이 호출할 수 있을 때만 목록에 추가합니다. 없어도 핵심 절차로 편집할 수 있습니다. MCP는 사용하지 않습니다.

납품 전에 모호한 홍보 문구가 있는지 살피는 대상은 새로 쓴 제목과 설명뿐입니다. 이 점검으로 전사문, 인용, 대사, 자막, 타이밍을 바꾸지는 않습니다.

## agy (Antigravity CLI)

`agy`는 구현과 수정을 맡는 쓰기 가능 역할입니다. 읽기 전용 조사나 검토에는 쓰지 않습니다. 모든 기본 preset에 들어 있지만, 팀장과 메인 모드에서 `pi-acp-bridge`가 이 호스트의 `agy` 실행을 지원한다고 응답해야 `member_run`으로 시작할 수 있습니다. 브리지가 없거나 사용할 수 없는 환경이면 일반 pi 역할은 그대로 쓸 수 있고, `agy`를 맡기려 하면 이유를 알려 줍니다. 브리지를 설치하거나 설정을 바꾼 뒤에는 `/reload`로 다시 확인합니다.

`agy`는 `team/<preset>.agy` 모델로 등록되지 않습니다. `/team routes`에서는 `acp:agy`로 구분하며, pi 모델 전환이나 fallback 대상에 넣지 않습니다. 기본 preset은 모델과 effort를 지정하지 않습니다. 호스트 preset에서만 [agy 모델과 effort](configuration.md#역할-설정)를 지정할 수 있습니다. 상태에는 비용 대신 입출력 토큰 합계와, 브리지가 알려 준 경우 최근 잔여 할당량을 표시합니다.

## `modeler`의 3D 작업 절차

`modeler`는 구성원마다 전용 헤드리스 Blender를 사용합니다. `blender-core`에서 작업에 맞는 스킬과 스크립트를 찾고, 메시를 작업한 뒤에는 `blender-asset-qa`로 검사합니다. 납품 전에는 `model-delivery-checks`에 따라 내보낸 컬렉션의 삼각형 수와 누락된 이미지 파일을 확인합니다. GLB를 다시 불러 크기와 삼각형 수를 비교하고 필수 확장도 보고합니다.

기준 이미지나 여러 방향의 도면으로 에셋을 재현할 때는 [`reference-to-3d`](../role-skills/cc-blender/skills/reference-to-3d/SKILL.md)부터 읽습니다. 이 스킬은 기준 자료 분석, 뷰 정합, 윤곽을 따른 메시 제작, 아틀라스 UV 맞춤과 검증에 필요한 스킬을 안내합니다. [`cc-blender`의 재현 스킬](../role-skills/cc-blender/PROVENANCE.md)은 기본 preset에서 `modeler`의 `skills` 목록에만 들어가며, 핵심 스킬처럼 프롬프트에 본문을 넣지 않습니다. pi-team과 함께 갱신되므로 호스트에 같은 스킬을 따로 설치할 필요가 없습니다. 이미지 분석 스크립트에는 스킬에 명시한 로컬 Python 패키지가 필요합니다.

다음 네 절차는 핵심 스킬이 아니라 `skills` 목록에 있으므로 작업에 해당할 때 읽습니다.

- [`character-modeling-process`](../role-skills/character-modeling-process/SKILL.md): 그림이나 캐릭터 설정 문서를 바탕으로 캐릭터나 마스코트를 만들고, 외형을 검증하거나 리깅과 반복 애니메이션을 작업할 때 씁니다.
- [`mech-modeling-process`](../role-skills/mech-modeling-process/SKILL.md): 관절이 있는 하드서피스 기계나 메카를 만들고, 부품이 맞물리는지, 틈이 충분한지, 의도한 범위로 움직이는지 확인할 때 씁니다.
- [`environment-shot-stages`](../role-skills/environment-shot-stages/SKILL.md): 골목, 거리, 방 같은 환경 장면을 밤·비·안개 같은 분위기까지 만들 때 씁니다. 형태(클레이) → 단색 → 텍스처 → 셰이딩 → 조명 → 안개 → 날씨 → 후처리의 여덟 단계로 쌓고, 단계마다 같은 카메라로 렌더를 남겨 단계별 분해 이미지로 보여 줍니다.
- [`cinematic-camera-move`](../role-skills/cinematic-camera-move/SKILL.md): 피사체를 드러내거나 따라가는 등 영상용 카메라 움직임을 만들 때 씁니다. 샷의 시작과 끝 구도를 정하고, 프리뷰로 움직임과 컷 사이의 연속성을 확인한 뒤 최종 프레임 시퀀스를 편집에 넘깁니다.

캐릭터처럼 생긴 메카를 만들 때는 외형과 캐릭터를 알아볼 수 있게 하는 특징에 캐릭터 절차를 적용하고, 부품의 결합과 동작에 기계 절차를 적용합니다.

외부 도구를 금지하지 않은 작업에서는 기어, 키, 축, 베어링, 가드, 구멍을 낸 판 같은 부품을 `forma-hard-surface`에 따라 [Forma](https://github.com/wrong-nebula/forma)(`forma-3d@0.4.5`)로 만들고 Blender에서 마무리할 수 있습니다. Forma는 GPL-3.0-or-later이므로 저장소에 포함하지 않고 외부 명령으로만 실행합니다.

## 팀원 전용 MCP 서버

팀원 전용 MCP 서버는 팀원이 처음 도구를 호출할 때 시작하고, 팀원 세션이 끝날 때 프로세스 그룹째 종료합니다(SIGTERM, 5초 뒤 SIGKILL). 도구를 쓰지 않는 팀원은 서버를 띄우지 않으며, 도구 정의는 `~/.cache/pi-team/mcp/<이름>-tools.json`에 캐시합니다.

`mcp: ["blender"]`인 팀원은 첫 Blender 호출 때 자기 전용 헤드리스 Blender와 [mcp-for-blender](https://github.com/ahujasid/mcp-for-blender) 서버를 빈 포트로 띄우고, 끝날 때 함께 종료합니다. mcp-for-blender 릴리스는 pi-team이 확인한 버전으로 고정되어 있습니다(`blender-mcp/launch.py`의 `DEFAULT_RELEASE`). pi-team이 addon의 내부 서버를 직접 띄우기 때문에 새 릴리스가 그 내부를 바꾸면 호출이 응답하지 않을 수 있어서입니다. 다른 릴리스를 쓰려면 환경 변수 `PI_TEAM_BLENDER_MCP`로 지정합니다. 저장하지 않은 장면을 잃지 않도록 유휴 종료는 하지 않습니다. 메인 세션과 팀장은 Blender를 띄우지 않으며, 여러 팀원이 동시에 각자의 Blender를 쓸 수 있습니다. 서버 도구는 `mcp__blender__execute_blender_code`, `get_scene_info`, `look`, `search_assets`, `import_asset`, `get_addon_status` 이름으로 등록됩니다. 필요한 것은 PATH의 `blender`(macOS는 `/Applications/Blender.app`도 찾음), `uv`(`uvx`), `python3`입니다. mcp-for-blender는 시작할 때마다 최신판을 받고, 서버와 Blender 애드온은 같은 판을 씁니다. Blender 출력은 `~/.cache/pi-team/blender-mcp/`에 남습니다.

`mcp: ["rea"]`인 팀원은 [REA](https://github.com/morluto/rea)(`rea mcp`)를 씁니다. REA 도구는 260개가 넘고 정의가 수 MB이므로, 팀원에게는 중계 도구 세 개만 등록합니다. `rea_tools`는 이름과 설명으로 도구를 검색하고, `rea_tool_schema`는 한 도구의 입력 스키마를 보여 주며, `rea_call`은 도구 하나를 실행합니다. REA는 첫 호출 때 시작하고, 10분 동안 호출이 없으면 종료한 뒤 다음 호출 때 다시 시작합니다(열었던 대상은 닫히며, 결과에 재시작 안내가 붙습니다). 유휴 시간은 `PI_TEAM_REA_IDLE_MINUTES`로 바꾸고, `0`이면 유휴 종료를 끕니다. 호출 하나의 제한 시간은 1시간입니다. 필요한 것은 `rea`(`brew install rea`)이고, 네이티브 디컴파일에는 Ghidra와 JDK 25 이상이 필요합니다. 확장은 `GHIDRA_INSTALL_DIR`가 없으면 Homebrew(`opt/ghidra/libexec`)와 `/opt/ghidra`, `/usr/share/ghidra`에서 Ghidra를 찾고, `JAVA_HOME`이 25 미만이면 Homebrew `openjdk*`, `/Library/Java/JavaVirtualMachines`, `/usr/lib/jvm`에서 가장 새 JDK 25 이상을 골라 넘깁니다. Ghidra JVM은 REA가 종료할 때 함께 정리됩니다.

## 읽기 전용 검토 도구와 운영 명령

`tools/`의 Rust 프로그램 `pi-team-tools`는 읽기 전용 역할이 bash 없이 저장소를 살펴보게 하고, 사람이 손으로 하던 운영 작업을 한 번에 실행합니다. 명령줄에서 직접 실행할 수도 있습니다(`tools/target/release/pi-team-tools --help`). `cargo`가 필요하며, 빌드와 재빌드, 실패했을 때의 동작은 [설치와 설정](configuration.md#rust-도구-프로그램)에 있습니다.

### 검토 도구

`mcp: ["review"]`인 역할은 다음 도구를 받으며, 기본 preset에서는 `scout`, `reviewer`, `ux-reviewer`, `security-reviewer`가 해당합니다. 도구는 역할 전용 확장(`repo-tools/extension.ts`)이 등록하므로 메인 세션과 팀장에는 나타나지 않습니다. 저장소를 바꾸는 도구가 아니므로 `readOnly` 역할은 이 도구를 써도 변경 파일 목록을 제출할 필요가 없습니다. 스킬을 선택하기 전에도 이 도구를 쓸 수 있습니다.

| 도구 | 하는 일 |
|---|---|
| `repo_search` | 추적 중인 파일을 정규식으로 검색합니다(`git grep -E`). 경로 glob, 경로 제한, 특정 커밋(`rev`)에서의 검색, 결과 수 제한(기본 50)을 지원합니다. |
| `repo_show` | 파일의 줄 범위를 줄 번호와 함께 보여 줍니다. 작업 트리 또는 특정 커밋에서 읽으며 기본은 400줄, 한 번에 최대 2000줄입니다. |
| `repo_diff` | `<base>..<target>`(또는 `...`) 사이의 변경 파일 목록, 추가·삭제 줄 수, diff를 보여 줍니다. 경로 제한과 `statOnly`를 지원합니다. |
| `repo_log` | 커밋 이력(해시, 날짜, 작성자, 제목)을 경로와 개수(기본 20)로 제한해 보여 줍니다. `files`로 커밋별 변경 파일을 붙입니다. |
| `repo_scan` | 비공개 키, 클라우드·API 토큰, 추적 중인 `.env` 파일, 하드코딩된 비밀번호, 셸 `eval`과 `curl \| sh`를 찾습니다. 작업 트리, 커밋, 또는 범위에서 추가된 줄만 검사하며, 알려진 형태의 비밀 값(토큰, 비공개 키 본문, `.npmrc`의 인증 값, `.env`·YAML의 따옴표 없는 값 등)은 가려서 출력합니다. 이 마스킹은 실수로 비밀이 기록에 남는 일을 줄이는 최선 노력이며, 보안 경계는 아닙니다. 같은 파일을 다른 도구로도 읽을 수 있고, 패턴에 맞지 않는 값은 가려지지 않습니다. `.env.example` 같은 템플릿과 자리표시 값은 결과에서 뺍니다. |
| `repo_audit` | `Cargo.lock`이 있으면 `cargo audit`, `package-lock.json`이 있으면 `npm audit --json`을 실행해 같은 형식으로 요약합니다. 도구가 설치되어 있지 않으면 실행하지 않고 그렇다고 보고합니다. lock 파일이 심볼릭 링크이면 읽지 않고 오류로 보고합니다. 임시 사본에서는 프로젝트의 `.npmrc`가 적용되지 않아 비공개 scope의 패키지 이름이 기본 registry로 갈 수 있으므로, 프로젝트에 `.npmrc`가 있거나 lock 파일이 기본이 아닌 registry에서 받은 패키지를 담고 있으면 `npm audit`을 실행하지 않고 `skipped`와 그 이유를 보고합니다. 네트워크가 필요할 수 있습니다. |

저장소를 바꾸지 않도록 다음을 지킵니다. 이 내용은 `tools/tests/`의 임시 git 저장소 테스트로, 실행 전후의 `git status --porcelain`, `.git` 아래 파일, `.git/index`의 수정 시간이 같은지 확인합니다.

- git은 셸 없이 인수 배열로 호출하며 `--no-optional-locks`, `GIT_OPTIONAL_LOCKS=0`을 쓰므로 `git status` 같은 인덱스 갱신이 일어나지 않습니다. 저장소 설정에 있는 `core.fsmonitor`, 외부 diff, pager, hook은 실행하지 않고, `log.showSignature=false`와 `GIT_NO_LAZY_FETCH=1`을 지정하므로 서명 검증(`gpg.program`)이 돌지 않으며 partial clone에서 빠진 객체를 원격에서 받아 오지도 않습니다. 범위 검사(`repo_scan`의 `range`)는 diff 접두사를 `a/`, `b/`로 고정해 사용자의 `diff.noprefix` 같은 설정에 영향을 받지 않습니다.
- `-`로 시작하는 리비전은 거부하고, 경로는 저장소 안으로 제한합니다. `.git` 안과 저장소 밖을 가리키는 심볼릭 링크는 읽지 않습니다.
- `repo_audit`은 lock 파일을 임시 폴더에 복사해서 실행하며(`npm audit --package-lock-only --ignore-scripts`, `cargo audit --file`), 저장소의 lock 파일을 건드리지 않습니다.
- 출력은 도구마다 60000바이트(`--max-bytes`, 최대 400000)로 제한합니다. 한도를 넘는 `repo_diff`·`repo_log`·`repo_search`는 실패하지 않고 한도까지 온전한 줄만 보여 준 뒤, 잘렸다는 표시와 함께 전체 크기(또는 읽기 한도 `max-bytes`의 2배+4096바이트를 넘었다는 사실)와 범위를 줄이는 방법(`path`, `statOnly`, `context`, `max` 등)을 알립니다. 전체 출력이 필요한 내부 호출(파일 목록 등)이 한도를 넘으면 바이트 한도를 적은 오류로 끝납니다. 하위 프로세스는 제한 시간이 지나면 프로세스 그룹째 종료합니다.
- partial clone에서 빠진 blob은 `repo_scan`이 "unreadable"로 따로 세고 경고 줄을 출력하므로, `findings: 0`이 "문제 없음"으로 읽히지 않습니다(크기를 알 수 없는 blob을 "큰 파일"로 세지도 않습니다).
- `GIT_NO_LAZY_FETCH`는 git 2.45부터 있습니다(2.45.0 릴리스 노트의 `git --no-lazy-fetch` 항목). 더 오래된 git에서는 partial clone 저장소의 리비전을 읽는 명령(`rev`, `range`, `log`, `diff` 등 리비전을 해석하는 모든 명령)을 원격에서 객체를 받아 올 수 있다는 이유로 거부하고 오류에 이유를 적습니다. 작업 트리를 읽는 명령은 영향이 없습니다.

### qa-tester의 브라우저 검증

`qa-tester`는 일반 bash에서 pi-team이 고정한 `@playwright/cli`를 사용합니다. 역할 지침에 나온 절대 경로로 `playwright-cli`를 실행하고, 호출할 때마다 `NO_UPDATE_NOTIFIER=1`로 npm 업데이트 조회를 끕니다. `npx`, `playwright_cli.sh`, PATH에 있는 다른 CLI로 대체하지 않습니다. pi-team 설치 폴더에서 CLI나 필요한 패키지를 찾지 못하면 누락 사실을 보고하고 브라우저 검증은 건너뜁니다. 호환 Chromium만 없다면 아래의 브라우저 캐시 안내를 따릅니다.

### reviewer의 실행 검증

기본 `reviewer`는 커밋하지 않은 변경도 `git diff`와 `git diff --cached`로 직접 확인합니다. 샌드박스에서 테스트나 재현 스크립트를 실행할 수 있으며, 화면을 바꾼 변경은 pi-team과 함께 설치된 `playwright-cli`로 헤드리스 Chromium에서 확인합니다. Linux에서는 `/usr/bin/bwrap`, macOS에서는 `/usr/bin/sandbox-exec`가 필요합니다. 도구가 없거나 샌드박스를 시작하지 못하면 일반 bash로 다시 실행하지 않습니다. 이 제한은 `reviewer`의 bash에만 적용됩니다.

bash 호출마다 새로 만든 폴더를 `HOME`과 `TMPDIR`로 씁니다. 저장소를 포함한 기존 파일에는 직접 쓸 수 없습니다.

- **Linux:** 실제 홈 전체와 `/tmp`, `/var/tmp`, `/run/user` 등을 가립니다. 홈 안에서 현재 체크아웃(연결된 Git worktree의 공용 `.git` 포함), `~/.agents/skills`, Playwright 브라우저 캐시와 필요한 CLI 경로만 읽기 전용으로 다시 연결합니다. 검사에서 발견한 유닉스 소켓과, 권한이 없어 내용을 확인하지 못한 디렉터리는 가립니다. 작업 디렉터리가 가려야 할 경로라면 그 경로를 오류로 알립니다. 개인 Git 설정은 다시 열지 않습니다. 실제 홈 자체나 홈 전체를 관리하는 Git 저장소, 공용 임시 폴더처럼 별도로 가린 위치의 작업 트리에서는 bash를 시작할 수 없습니다.
- **macOS:** 실제 홈의 파일은 읽을 수 있지만, 홈이나 `/private/tmp`, `/private/var/folders`(`/tmp`, `/var/folders` 별칭 포함) 아래 유닉스 소켓에는 연결할 수 없습니다. 호출마다 만든 임시 폴더 안의 소켓만 이 제한에서 제외합니다. 임시 폴더에 복사한 파일을 직접 실행하는 것도 막습니다. Apple Events 전송, Mach 서비스 조회·등록, 시스템의 `launchctl`, `osascript`, `open` 실행 제한은 유지합니다.
- **남는 위험:** 이 샌드박스는 실수로 인한 쓰기를 막는 장치이지, 신뢰하지 않는 코드를 실행하는 일반 목적 격리 환경이 아닙니다. 네트워크를 공유하므로 루프백 TCP 서비스와 Linux의 abstract 유닉스 소켓에는 여전히 접근할 수 있습니다. 가리지 않은 곳의 경로 기반 소켓과 이미 넘겨받은 통신 권한도 남을 수 있습니다. Linux에서는 호출 지연을 줄이기 위해 다시 연 경로 중 `.git`, 체크아웃의 일반 `node_modules`, Playwright의 `ms-playwright` 캐시와 Rustup의 `toolchains`는 검사하지 않습니다. pi-team의 `node_modules/.bin`과 Playwright 패키지 폴더는 예외로 검사합니다. 검사하지 않은 경로의 소켓이나 검사 뒤에 새로 생긴 소켓은 가려지지 않습니다.

Linux와 macOS 모두 PATH 맨 앞에 놓인 pi-team의 `playwright-cli`를 바로 실행합니다. `playwright-cli open <URL> --browser chromium`으로 열고 `--headed`는 쓰지 않습니다. 외부 `playwright` 스킬은 사용법만 참고하고, `npx`나 `playwright_cli.sh`로 CLI를 다시 내려받지 않습니다. PATH에서 `playwright-cli`를 찾지 못하면 Bash가 `command not found`를 출력하고 종료 코드 127을 반환합니다. 이 경우 일반 샌드박스 명령은 계속 쓸 수 있습니다.

CLI와 맞는 리비전의 Chromium이 호스트의 `PLAYWRIGHT_BROWSERS_PATH`에 있어야 합니다. 기본값은 Linux의 `~/.cache/ms-playwright`(`XDG_CACHE_HOME`을 설정했다면 그 아래)와 macOS의 `~/Library/Caches/ms-playwright`입니다. 브라우저를 열 때 `Executable doesn't exist`가 나오면 샌드박스 밖에서 pi-team 설치 폴더의 `./node_modules/.bin/playwright-cli install-browser chromium`을 실행하세요.

브라우저 프로필, 세션, 스냅샷과 스크린샷은 `cd "$TMPDIR"`로 이동한 뒤 임시 폴더에 둡니다. macOS에서 기본 Chromium은 Mach 제한에 걸리므로 임시 Playwright 설정의 `browser.launchOptions.executablePath`에 설치된 `chrome-headless-shell`의 절대 경로를 지정하고 `args`에 `--single-process`, `--disable-gpu`, `--disable-crash-reporter`를 넣습니다. `open`에 `--config "$TMPDIR/<설정 파일>"`을 넘깁니다. 이 모드는 렌더러가 별도 프로세스로 격리되지 않으므로 신뢰할 수 있는 로컬 화면만 엽니다.

열기, 화면 확인, 갈무리와 종료를 한 bash 호출에 묶습니다. 실패하더라도 자신이 띄운 브라우저와 서버는 종료합니다. macOS에서는 명령이 끝나거나 구성원이 종료 신호를 처리할 때 샌드박스 프로세스 그룹을 정리합니다. 별도 그룹으로 분리된 자식이나 `SIGKILL`로 강제 종료된 구성원까지 정리한다고 보장하지는 않습니다. 호출이 끝나면 임시 폴더를 삭제하고, 삭제에 실패하면 명령 결과와 별도로 경고합니다. 나중에 필요한 관찰 결과는 보고서에 적습니다. 갱신 뒤에는 main 세션에서 `/reload`하고 구성원을 새로 실행해야 샌드박스 bash와 읽기 전용 보고서 저장이 적용됩니다.

실제 샌드박스 검사는 해당 실행 파일이 있는 호스트에서 `PI_TEAM_REVIEWER_SANDBOX_TEST=1 npm test -- reviewer-bash.test.ts`로 실행할 수 있습니다.

### 운영 명령

`/team ops <명령>`은 사람이 입력하는 명령이고, 팀장과 메인 세션에는 같은 기능의 `team_ops` 도구가 있습니다. 모두 모델 비용 없이 로컬 프로그램이 계산합니다. `stats`와 `hosts`는 읽기만 하지만, `test`는 읽기 전용이 아닙니다. 대상 저장소(현재 디렉터리가 pi-team 저장소이면 그곳, 아니면 `repo` 인수)의 테스트 코드를 실제로 실행하므로 신뢰하는 저장소에서만 사용합니다. 격리되는 것은 HOME과 Pi 에이전트 디렉터리이며, 코드 실행 자체는 막지 않습니다. 모델이 `team_ops` 도구로 `test`를 호출하면 실행할 저장소와 옵션을 보여 주고 사용자에게 확인(`ctx.ui.confirm`)을 받으며, 대화형 화면이 없으면 거부합니다. 사용자가 직접 입력하는 `/team ops test`는 확인 없이 실행합니다.

| 명령 | 하는 일 |
|---|---|
| `stats [--since YYYY-MM-DD] [--role <역할>] [--json]` | `~/.pi/agent/teams/stats`의 기록을 읽어 팀 수, 역할별 위임 수, 중단 비율(구성원과 팀장을 나눠), 자체 런타임과 이전 백엔드의 구성원 실행 수(세션 ID가 `r-…` 형식이면 자체 런타임), 소요 시간(재개한 실행은 따로), 비용과 토큰, 품질 기록 분포를 보여 줍니다. 읽기만 합니다. 형식은 [실행 기록과 회고](stats-and-retro.md)를 따릅니다. |
| `hosts [호스트...] [--no-local] [--json]` | 이 컴퓨터와 지정한 SSH 호스트(생략하면 `main.json`의 `retroHosts`)에서 pi 버전, 설치된 pi-team 커밋(`~/.pi/agent/git/github.com/zerodice0/pi-team`), `settings.json`의 pi-team 패키지 출처를 읽어 표로 비교합니다. 호스트 이름은 `retroHosts`와 같은 규칙으로 검사하고, 원격에서 실행하는 명령은 고정된 문자열이며 `sh -c`로 감싸 fish 로그인 셸에서도 동작합니다. 설치 폴더가 없고 `settings.json`이 pi-team을 로컬 경로 패키지로 가리키면(상대 경로는 에이전트 폴더 기준, `~/` 지원, 공백이 든 경로는 찾지 못함) "not installed" 대신 `(local path)` 표시와 함께 그 경로의 최근 커밋과 변경 파일 수를 읽습니다. 원격은 아무것도 바꾸지 않습니다. |
| `test [--suite node\|rpc\|all] [--file <이름>] [--name <패턴>] [--case <사례>]` | README의 테스트 절차를 한 번에 실행합니다. 임시 HOME과 `PI_CODING_AGENT_DIR`, `test-preload.ts`, Herdr 환경 변수 제거, 끝난 뒤 임시 폴더 삭제를 하고 통과·실패 수와 실패한 테스트 위치를 요약합니다. `--suite rpc`는 `tests/handoff-rpc.py`를 실행하며, 비용이 드는 `tests/handoff-cache.py`는 포함하지 않습니다. 제한 시간은 40분입니다. |

`test`는 한 번에 하나만, 사용자가 요청했을 때 실행합니다. `package.json`에 `npm test`가 있다면 터미널에서 Node 테스트만 돌릴 때는 그것으로 충분합니다. `/team ops test`는 세션 안에서 같은 격리 절차를 실행하고, 필요하면 RPC 테스트를 더해 요약까지 받고 싶을 때 씁니다.
