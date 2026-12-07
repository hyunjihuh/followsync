# FollowSync

ID40018 Mini Project 2, Team 7

유튜브 튜토리얼을 단계별로 나누고, 웹캠으로 진행 상황을 보면서 영상을 맞춰주는 웹앱입니다.
맥에 연결된 웹캠이나 연속성 카메라로 연결한 아이폰을 사용할 수 있습니다.


## 실행

```
pip install -r backend/requirements.txt
cp .env.example .env
uvicorn backend.main:app --reload
```

http://localhost:8000 에서 확인할 수 있습니다. ffmpeg는 없으면 pip 패키지에 든 걸 씁니다.
API 키가 없으면 샘플 데이터로 돌아갑니다.

## 카메라 자동 판정

`.env`에 `OPENAI_API_KEY`를 설정하고 영상 링크를 분석합니다. **Camera on**으로 카메라를 켜고, 아이폰을 연속성 카메라로 연결했다면 카메라 목록에서 선택합니다.

비스듬히 설치한 카메라는 **Calibrate mat**에서 보정할 수 있습니다. 작업 매트의 모서리를 왼쪽 위부터 시계 방향으로 네 번 지정하고, 매트 가로·세로 길이를 같은 단위로 입력한 뒤 **Save calibration**을 누릅니다. 정사각형 매트는 기본값 `1 × 1`을 사용합니다. 보정값은 브라우저에 카메라별로 저장됩니다. 카메라나 매트 위치가 바뀌면 코너를 다시 지정합니다.

브라우저의 MediaPipe 손 추적과 작업 영역의 프레임 비교로 움직임을 감지합니다. 카메라 아래에 작업 상태가 표시됩니다. 움직임이 멈추고 손이 작업 영역을 가리지 않는 첫 프레임에서 OpenAI Decisions API의 GPT‑6 Luna(`gpt-6-luna`)에 사진 한 장을 보내 현재 단계의 기준 사진과 비교합니다. 보정값이 있으면 매트 영역을 위에서 본 형태로 변환해 전송합니다. 응답을 기다리는 동안 움직임이 재개되면 해당 판정은 폐기합니다. 완료가 확인되면 다음 단계로 넘어갑니다.


## 역할

- 인터랙션 디자인: frontend 화면 쪽
- 영상 분석 (현지): backend/analyze
- 단계 연동: backend/check, frontend/js/sync.js

각자 브랜치에서 작업하고 나중에 main으로 합칩니다.
같이 쓰는 파일을 고칠 때는 미리 말해주세요.
