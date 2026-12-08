# 결정 페이지

이 문서는 `team_decide`로 게시하는 결정 페이지와 내장 서버, 원격 접근, 외부 게시 서비스 설정을 설명합니다. [README로 돌아가기](../README.md)

메인 모드 세션이나 팀장에게 스크린샷이나 영상과 함께 선택지를 보여 달라고 하면, `team_decide`가 결정 페이지를 게시합니다. 각 카드에는 해당 결정의 설명과 자료, 선택지가 차례로 나옵니다. 모든 답변을 한 번에 제출하면 기다리던 세션이 선택한 값과 메모를 받아 자동으로 이어갑니다. 제출할 때 세션이 닫혀 있으면 같은 메인 세션이나 팀장을 다시 열었을 때 답변을 전달합니다.

기다리는 동안 상태 줄, 팀 패널과 보드에 `? needs you`와 페이지 URL이 표시되고, Herdr는 pane을 차단 상태로 표시합니다. `/team decision show`는 현재 URL을 보여 줍니다. `/team decision cancel`은 아직 제출되지 않은 결정을 취소하고, `/team decision republish`는 같은 링크의 서버를 다시 띄우거나 같은 slug로 외부 게시 명령을 다시 실행합니다. 한 세션에서 동시에 기다릴 수 있는 결정 페이지는 하나입니다. 사용자가 채팅으로 답했거나 페이지를 바꿔야 할 때는 모델도 `team_decide`에 `action: "cancel"`을 넘겨 자기 세션의 미응답 페이지를 취소할 수 있습니다. 취소한 뒤 새 페이지를 게시할 수 있습니다.

pi-team에 답변이 저장되지 않은 페이지는 게시 후 7일이 지나면 만료됩니다. 만료된 내장 페이지는 답변을 받지 않으며, pi-team은 만료된 외부 페이지의 답변을 더 이상 확인하지 않습니다. 외부 게시물은 게시 서비스에서 직접 삭제해야 합니다.

게시할 때는 `title`, `decisions` 배열, 본문에 사용한 `language` 태그(예: `ko`)를 넘깁니다. `intro`는 선택 사항입니다. 각 결정에는 `id`, `title`, `context`를 적고, 필요하면 `visuals`(`path`, `caption`)와 `note`(메모 칸 표시 여부)를 지정합니다. 결정마다 `options`(`value`, `label`, 선택 사항인 `detail`, `recommended`)를 주거나, 대신 `freeText: true`를 줍니다. 자료 경로는 작업 디렉터리 기준 상대 경로나 절대 경로를 쓸 수 있습니다. 자료는 심볼릭 링크가 아닌 일반 파일이어야 하며, 앞부분의 바이트가 확장자가 나타내는 이미지·동영상 형식과 맞아야 합니다. 맞지 않으면 게시를 거부하고, 복사할 때도 링크를 따라가지 않습니다. 게시하기 전에 사용자에게 보여 줘도 되는 파일인지 확인하세요.

## 내장 서버

설정이 없어도 `http://127.0.0.1:47831`에서 동작합니다. 이 주소는 pi-team을 실행 중인 컴퓨터에서만 열 수 있습니다. 서버는 첫 결정 페이지를 게시할 때 시작하며, 같은 데이터 디렉터리를 쓰는 여러 세션이 공유합니다. 제출을 기다리는 페이지가 없으면 약 30초 뒤 종료합니다. `bind`나 `port`를 바꾸려면 기존 페이지를 모두 끝내고 서버가 종료된 뒤 새 페이지를 게시하세요. 서버가 시작되지 않으면 데이터 디렉터리(기본값 `~/.pi/agent/teams/decision-pages/`)의 `daemon.log`를 확인하세요.

제어 포트 `127.0.0.1:47832`는 컴퓨터당 하나입니다. 다른 OS 계정이나 데이터 디렉터리는 같은 컴퓨터에서 내장 서버를 동시에 실행할 수 없습니다. 제어 포트의 응답에는 데이터 디렉터리의 `control.key`(소유자만 읽을 수 있는 무작위 값)가 반영되므로, 다른 계정이 포트를 먼저 차지해도 pi-team은 그 프로세스를 내장 서버로 인정하지 않고 오류를 냅니다. Pi가 단일 실행 파일로 배포됐고 호환되는 `node`를 찾지 못하면, 서버는 Pi 프로세스 안에서 실행되며 그 Pi가 종료되면 함께 종료됩니다.

원격 설정 없이 대화형 세션에서 처음 게시할 때, Tailscale에 로그인되어 있으면 다른 기기에서 페이지를 열지 묻습니다. 사용자가 동의하면 내장 서버의 `127.0.0.1` 주소로 연결하는 **tailnet 전용** Tailscale Serve 규칙을 추가하고, 확인한 HTTPS 주소를 `~/.pi/agent/teams/main.json`의 `decisionPages.publicUrl`에 저장합니다. Funnel을 켜거나 인터넷에 공개하지 않습니다. Serve 설정이 실패하면 로컬 링크를 사용하고 재시도 방법과 수동 설정 명령을 안내합니다. Tailscale을 사용할 수 없으면 프로그램을 실행하고 로그인한 뒤 `/team decision setup`으로 다시 시도할 수 있습니다. 대화형 UI가 없거나 이미 원격 설정(`publicUrl`, 루프백이 아닌 `bind` 또는 외부 게시 서비스)이 있으면 묻지 않습니다.

첫 질문에서 이 컴퓨터에서만 열기를 선택해도 `main.json`은 바뀌지 않습니다. 선택한 결과와 수동 설정 안내 여부는 `~/.pi/agent/teams/decision-access.json`에 저장합니다. 나중에 묻기를 선택하면 다음 게시 때 다시 묻습니다. `/team decision setup`으로 다시 설정하거나 이후 링크를 로컬로 바꿀 수 있습니다. `/team setup` 메뉴의 결정 페이지 항목도 같은 설정을 엽니다. 이 경로는 메인 모드를 켜지 않은 메인 세션에서도 쓸 수 있고, `/team decision setup`은 메인 모드를 켠 세션이나 팀장에서만 실행됩니다. 이미 외부 게시 서비스를 사용하고 있다면 로컬 전환을 명시적으로 확인한 뒤 `decisionPages`에서 `publishCommand`와 `answersUrl`을 삭제합니다. pi-team이 추가한 Serve 규칙이 있으면 삭제할지 별도로 확인합니다. 규칙을 남기면 링크가 로컬로 바뀌어도 Tailscale의 포워딩은 유지됩니다.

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

## 외부 게시 서비스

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
