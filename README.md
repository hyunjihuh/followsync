# FollowSync

ID40018 Mini Project 2 · Team 7

유튜브 튜토리얼 링크를 넣으면 AI가 단계를 나누고, 웹캠으로 손작업 진행을 보면서 영상을 반복하거나 다음 단계로 넘겨주는 웹앱.

지금은 **웹캠 기반**. 폰 연결(QR)은 나중에 붙인다.

---

## 실행

```bash
pip install -r backend/requirements.txt
cp .env.example .env        # OPENAI_API_KEY 넣기 (없으면 mock 모드로 돈다)
uvicorn backend.main:app --reload
```

http://localhost:8000 열기. FFmpeg가 설치돼 있어야 한다 (`brew install ffmpeg`).

**Mock 모드**: API 키가 없거나 `MOCK=1`이면 OpenAI를 부르지 않는다.
- Analyze는 `data/samples/frog.json` 단계를 돌려준다
- Check는 각 단계에서 3번째 확인 때 "완료"를 돌려준다

그래서 키 없이도 화면 → 영상 → 카메라 → 반복/넘김 흐름 전체를 테스트할 수 있다.

---

## 구조와 담당

```
backend/
  main.py              FastAPI 앱, 프론트 정적 파일 서빙
  schemas.py           공통 데이터 형식 (바꾸기 전에 팀에 공유)
  config.py            .env 읽기, 모델/속도 설정
  analyze/             ▶ Analyze video  - 현지
    pipeline.py          yt-dlp → FFmpeg → GPT 단계 분할 → 기준 프레임
    router.py            POST /api/analyze, GET /api/tutorials/{id}
  check/               ▶ Step matching  - (이름)
    judge.py             웹캠 프레임 + 현재 단계 → 완료 여부
    router.py            POST /api/check
frontend/
  index.html, css/     ▶ Interaction / UI - (이름), (이름)
  js/ui.js               화면 그리기만
  js/main.js             모듈 연결
  js/player.js           YouTube IFrame API (재생, 이동)
  js/camera.js           웹캠 (getUserMedia), 프레임 캡처
  js/sync.js           ▶ Sync - (이름)   반복/넘김 규칙, 확인 주기
data/
  samples/frog.json    mock용 샘플 튜토리얼 (W14 PoC 영상, 9단계)
  tutorials/           분석 결과 캐시 (git에 안 올라감)
docs/
  data-contract.md     Tutorial / Check 데이터 형식
```

각자 자기 폴더만 고치고, 공통 파일(`schemas.py`, `api.js`, `main.js`)을 바꿀 땐 미리 말하기.

---

## 브랜치 규칙

- `main`은 항상 실행되는 상태로 유지
- 각자 브랜치에서 작업: `analyze`, `check`, `ui`, `sync` 처럼 파트 이름으로
- 끝나면 PR 올리고 한 명 이상 확인 후 merge
- `.env`(API 키)는 절대 커밋하지 않기

```bash
git checkout -b analyze
# 작업
git add . && git commit -m "analyze: segment steps with GPT"
git push -u origin analyze
```

---

## 현재 상태

| 파트 | 상태 |
|---|---|
| 웹캠, 유튜브 재생, 구간 반복, 2번 연속 완료 시 넘김 | 동작 (PoC 이식) |
| Check (GPT 판정) | 동작. 다음 단계 설명 제거, 기준 프레임 있으면 같이 보냄 |
| Analyze: 다운로드, 프레임 추출 | 동작 |
| Analyze: 단계 분할, 기준 프레임 선택 | TODO (`pipeline.segment_steps`) |
| UI / 인터랙션 | 임시 레이아웃 |
| 음성 명령, 폰 연결 | 나중에 |
