# FollowSync

ID40018 Mini Project 2, Team 7

유튜브 튜토리얼 링크를 넣으면 단계별로 나누고, 웹캠으로 진행 상황을 보면서 영상을 반복하거나 다음 단계로 넘겨주는 웹앱입니다.
지금은 웹캠 기준으로 만들고, 폰 연결은 나중에 붙일 예정입니다.


## 실행 방법

```
pip install -r backend/requirements.txt
cp .env.example .env
uvicorn backend.main:app --reload
```

브라우저에서 http://localhost:8000 을 열면 됩니다.
ffmpeg가 필요합니다 (맥은 `brew install ffmpeg`).

`.env`에 OpenAI 키를 안 넣으면 mock 모드로 돌아갑니다.
분석은 샘플 단계(data/samples/frog.json)를 쓰고, 판정은 단계마다 세 번째 확인에서 완료로 처리해서
키 없이도 전체 흐름을 확인할 수 있습니다.


## 역할

- 인터랙션 디자인 (2명): 화면, 인터페이스, 주요 유저 플로우, 음성 넣을지 등
  - frontend/index.html, frontend/css/, frontend/js/ui.js
- 영상 분석 (현지): 유튜브 링크를 받아서 단계 나누기
  - backend/analyze/
- 단계 연동 (1명): 웹캠 화면을 현재 단계와 비교하고, 결과에 따라 영상 반복/넘기기
  - backend/check/, frontend/js/sync.js

같이 쓰는 파일(backend/schemas.py, frontend/js/api.js, frontend/js/main.js)은 고치기 전에 단톡에 먼저 말해주세요.
데이터 형식은 docs/data-contract.md 에 정리해뒀습니다.


## 폴더

```
backend/
  main.py           서버 실행, 프론트 파일 서빙
  schemas.py        공통 데이터 형식
  config.py         .env 설정
  analyze/          영상 분석 (다운로드 → 프레임 추출 → 단계 나누기)
  check/            웹캠 프레임 판정
frontend/
  index.html, css/  화면
  js/ui.js          화면 그리기
  js/player.js      유튜브 플레이어
  js/camera.js      웹캠
  js/sync.js        구간 반복, 다음 단계로 넘기기
  js/main.js        위 파일들 연결
data/
  samples/          mock용 샘플 (W14 PoC 개구리 영상)
  tutorials/        분석 결과 저장 (git에 안 올라감)
```


## 작업 방식

각자 브랜치에서 작업하고 main에 PR로 합칩니다.
브랜치 이름은 interaction, analyze, sync 로 맞춰주세요.

```
git checkout -b analyze
git add .
git commit -m "단계 나누기 추가"
git push -u origin analyze
```

작업 시작 전에 `git pull origin main` 한 번씩 해주세요.
.env (API 키)는 올리지 말아주세요.


## 진행 상황

- 웹캠, 유튜브 재생, 구간 반복, 두 번 연속 완료면 넘기기: PoC에서 옮겨옴
- 웹캠 판정: 동작함. 다음 단계 설명은 빼고, 기준 프레임이 있으면 같이 보냄
- 영상 다운로드, 프레임 추출: 동작함
- 단계 나누기: 아직 (analyze/pipeline.py 의 segment_steps)
- 화면: 임시 레이아웃
- 음성, 폰 연결: 나중에
