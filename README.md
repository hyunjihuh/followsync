# FollowSync

ID40018 Mini Project 2, Team 7

유튜브 튜토리얼을 단계별로 나누고, 웹캠으로 진행 상황을 보면서 영상을 맞춰주는 웹앱입니다.
지금은 웹캠 기준이고, 폰 연결은 나중에 붙일 예정입니다.


## 실행

```
pip install -r backend/requirements.txt
cp .env.example .env
uvicorn backend.main:app --reload
```

http://localhost:8000 에서 확인할 수 있습니다. ffmpeg는 없으면 pip 패키지에 든 걸 씁니다.
API 키가 없으면 샘플 데이터로 돌아갑니다.


## 역할

- 인터랙션 디자인: frontend 화면 쪽
- 영상 분석 (현지): backend/analyze
- 단계 연동: backend/check, frontend/js/sync.js

각자 브랜치에서 작업하고 나중에 main으로 합칩니다.
같이 쓰는 파일을 고칠 때는 미리 말해주세요.
