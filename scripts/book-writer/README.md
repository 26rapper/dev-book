# book-writer

원고를 넣고 명령 하나로 개발일지·개념사전을 생성하는 CLI. 사이트(`docs/`) 빌드와 무관합니다.

## 사용법 (3줄)

1. 원고를 `inbox/YYYY-MM-DD.md` 로 저장한다.
2. `npm run book` 실행 → 생성된 파일을 확인한다.
3. `발행할까요? (y/n)` 에 `y` → 커밋·푸시(=출판). 처리된 원고는 `inbox/done/` 으로 이동.

## 셋업

API 키는 환경변수 `ANTHROPIC_API_KEY` 로만 읽습니다. 둘 중 하나:

- 셸 환경변수로 지정, 또는
- 저장소 루트에 `.env` 파일을 만들고 `ANTHROPIC_API_KEY=sk-ant-...` 한 줄 (`.env.example` 참고).

`.env` 는 `.gitignore` 에 있어 커밋되지 않습니다. 키를 코드·커밋에 넣지 마세요.

## 옵션

- `npm run book -- --dry-run` : API 호출 없이 프롬프트 구성과 생성될 파일 경로만 출력.

## 동작

- 원고에서 **알람 앱 서사**만 추려 `docs/journal/day-NN.md` (번호 자동) 생성.
- 원고에서 **배운 개념**을 뽑아 `docs/concepts/<kebab>.md` 로 생성하거나 기존 파일 보강.
- 문체 기준: 매 호출마다 `docs/journal/day-01.md` 와 기존 개념 파일들을 함께 넣어 통일.
- 원고에 `=== 파일: ... ===` 구분선이 있으면 그 분류를 존중하되, 없어도 동작.
- 모델: `claude-opus-4-8`.
