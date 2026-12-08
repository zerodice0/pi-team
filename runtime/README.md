# runtime/: 구성원 런타임

pi-team이 구성원을 실행하고, 제어하고, 상태를 읽는 부분입니다. pi-team의 다른 코드는 `runtime/index.ts`만 가져다 씁니다. `runtime-boundary.test.ts`가 이 경계를 확인합니다. 런타임 백엔드의 도구 이름, 이벤트, 세션 항목 형식, 환경 변수가 `runtime/` 밖에 직접 쓰이면 이 테스트가 실패합니다.

## 지금 백엔드: pi-subagents 0.90

| 파일 | 내용 |
|---|---|
| `pi-subagents/names.ts` | pi-subagents의 도구, 이벤트, 세션 항목 형식, 환경 변수, 경로 이름 |
| `pi-subagents/agents.ts` | 역할 agent 등록(`registerMemberAgent`), 모든 구성원에 실을 확장 등록(`memberExtensionRequirer`), 토큰·모델 수치 읽기(`requestFleet`) |
| `pi-subagents/runs.ts` | `subagent` 호출 해석, 결과 힌트, 패널용 실행 목록, async run 폴더 읽기, async widget 숨기기 |
| `pi-subagents/blockers.ts` | 세션 전환 전 남은 작업 조회. pi-subagents가 응답하지 않으면 `undefined`를 돌려주고 호출한 쪽이 추정으로 돌아갑니다. |

## 자체 백엔드로 옮기는 계획

구성원은 분리된 host 프로세스가 띄운 `pi --mode rpc` 자식으로 돌고, `member_*` 도구와 팀 우편으로 제어합니다. 설계와 단계 계획은 `docs/DESIGN-member-runtime.md`에 있습니다. 자체 백엔드는 같은 `runtime/index.ts`에서 고를 수 있게 붙입니다.

## 시험

- `npm test -- runtime-boundary.test.ts`: 경계 확인
- 백엔드 동작은 기존 테스트(`team-surfaces.test.ts`, `main-team.test.ts`, `handoff-subagent-status.test.ts`)와 `tests/handoff-rpc.py`가 확인합니다.
