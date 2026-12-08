# runtime/: 구성원 런타임

pi-team이 구성원을 실행하고, 제어하고, 상태를 읽는 부분입니다. pi-team의 다른 코드는 `runtime/index.ts`만 가져다 씁니다. `runtime-boundary.test.ts`가 이 경계를 확인합니다. 런타임 백엔드의 도구 이름, 이벤트, 세션 항목 형식, 환경 변수가 `runtime/` 밖에 직접 쓰이면 이 테스트가 실패합니다.

## 지금 백엔드: pi-subagents 0.90

| 파일 | 내용 |
|---|---|
| `pi-subagents/names.ts` | pi-subagents의 도구, 이벤트, 세션 항목 형식, 환경 변수, 경로 이름 |
| `pi-subagents/agents.ts` | 역할 agent 등록(`registerMemberAgent`), 모든 구성원에 실을 확장 등록(`memberExtensionRequirer`), 토큰·모델 수치 읽기(`requestFleet`) |
| `pi-subagents/runs.ts` | `subagent` 호출 해석, 결과 힌트, 패널용 실행 목록, async run 폴더 읽기, async widget 숨기기 |
| `pi-subagents/blockers.ts` | 세션 전환 전 남은 작업 조회. pi-subagents가 응답하지 않으면 `undefined`를 돌려주고 호출한 쪽이 추정으로 돌아갑니다. |

## 자체 백엔드(native, 시험 중)

`main.json`에 `"runtime": "native"`를 두거나 `PI_TEAM_RUNTIME=native`를 주면 worktree 팀장과 메인 모드가 pi-subagents 대신 이 백엔드를 씁니다. 기본값은 아직 pi-subagents입니다. 설계와 단계 계획은 `docs/DESIGN-member-runtime.md`에 있습니다.

구성원 하나는 분리된 `pi --mode json` 프로세스 하나입니다. 상주 서버, 소켓, 포트는 없습니다. brief는 stdin으로 넘기고, stdout과 stderr는 run 폴더의 파일로 바로 씁니다. 구성원은 응답을 마치면 스스로 끝납니다.

| 파일 | 내용 |
|---|---|
| `config.ts` | 런타임 선택(`runtimeName`, `nativeRuntime`), 기기 전체 상한(`maxMembersPerHost`, 기본 20), 환경 변수 이름. 모든 세션이 싣는 가벼운 파일입니다. |
| `native/store.ts` | `teams/<team>/runs/<runId>/`의 spec, status, delivery 읽기·쓰기, 프로세스가 사라진 run을 `lost`로 판정, 기기 전체 잠금 |
| `native/launch.ts` | 상한 확인 뒤 자식 인자·환경을 만들어 분리 실행. `PI_TEAM_PI_COMMAND`로 실행 명령을 바꿀 수 있습니다(시험용). |
| `native/control.ts` | `control/`에 임시 파일을 쓰고 이름을 바꿔 steer, follow_up, interrupt, stop을 보냅니다. |
| `native/member-run.ts` | 구성원 쪽: 상태·결과 기록, 제어 파일 적용, 무출력 알림, 빠른 기본 도구 5분 한도, 마감 전 CHECKPOINT steer |
| `native/delivery.ts` | 팀장 쪽: 끝난 run의 결과와 주의 알림을 한 번씩 전달하고, 압축으로 사라진 미응답 결과를 한 줄씩 다시 알립니다. |
| `native/tools.ts` | `member_run`, `member_resume`, `member_steer`, `member_stop`, `member_status`, `member_wait` |

평범한 세션은 이 백엔드를 싣지 않습니다. worktree 팀장은 시작할 때, 메인 모드는 처음 켤 때 `native-lead.ts`를 동적 import합니다. 구성원은 `PI_TEAM_RUN_DIR`이 있을 때만 구성원 쪽 코드를 싣습니다(팀 구성원은 `child.ts`, 메인 모드 구성원은 `models.ts`에서).

## 시험

- `npm test -- runtime-boundary.test.ts`: 경계 확인
- `npm test -- native-runtime.test.ts`: native 백엔드(가짜 pi `native/fixtures/fake-pi.mjs`로 실행·제어·전달·한도 확인)
- pi-subagents 백엔드 동작은 기존 테스트(`team-surfaces.test.ts`, `main-team.test.ts`, `handoff-subagent-status.test.ts`)와 `tests/handoff-rpc.py`가 확인합니다.
