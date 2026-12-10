# FollowSync

ID40018 Mini Project 2, Team 7

유튜브 튜토리얼을 단계별로 나누고, 웹캠이나 휴대폰 카메라로 진행 상황을 보면서 영상을 맞춰주는 웹앱입니다.
맥에 연결된 웹캠, 연속성 카메라로 연결한 아이폰, 또는 QR로 연결한 휴대폰 카메라를 사용할 수 있습니다.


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

카메라 영상 전체를 작업 영역으로 사용합니다. 브라우저의 MediaPipe 손 추적과 프레임 비교로 움직임을 감지하고, 카메라 아래에 작업 상태를 표시합니다. 손이 화면에서 벗어나거나 움직임이 멈추면 OpenAI Responses API의 GPT Instant(`chat-latest`)에 카메라 프레임을 보내 현재 단계의 완료 기준 사진과 비교합니다. 종이의 전체 외곽과 보이는 주름 패턴이 모두 일치하면 완료로 판정합니다. 응답을 기다리는 동안 움직임이 재개되어도, 현재 단계의 완료가 확인되면 다음 단계로 넘어갑니다.

## 사용성 테스트 CSV

필요하면 **Settings**에서 `Participant ID`를 입력하고 **Auto guide**를 설정합니다. **Start following**으로 시간을 재기 시작하고, 관찰자가 실제 종이 완성을 확인하면 **Finish session**을 누릅니다. 세션 요약 CSV에는 참가자 ID, 튜토리얼 제목, 소요 시간, 수동 조작 횟수와 총합이 들어갑니다.

판정 요청이 있는 세션에서는 `session.csv`, 요청 시각·단계·결과를 담은 `checks.csv`, AI에 보낸 JPEG 사진을 한 ZIP으로 다운로드합니다. 판정 요청이 없으면 세션 요약 CSV가 내려받아집니다. 종료할 때 응답을 기다리는 요청이 있으면, 응답이 도착하거나 대기 시간이 지나면 다운로드가 시작됩니다. **Settings**에서 마지막 기록을 다시 받을 수 있습니다.

## 휴대폰 카메라 연결

1. PC에서 휴대폰도 접속할 수 있는 **HTTPS 주소**로 FollowSync를 엽니다.
2. **Camera → Connect phone**을 누르고, 휴대폰 기본 카메라로 QR을 스캔합니다. QR은 한 번 사용할 수 있고 3분 뒤 만료됩니다.
3. 휴대폰 브라우저에서 **Start camera**를 누르고 카메라 권한을 허용합니다. 후면 카메라로 작업물을 비추고 페이지를 열어 두면 PC의 미리보기와 자동 단계 확인에 휴대폰 영상이 사용됩니다.
4. **Disconnect phone** 또는 **Stop camera**로 연결을 종료합니다. 새 QR로 다시 연결하거나 **Camera on**으로 PC 웹캠을 켤 수 있습니다.

### 같은 Wi-Fi에서 로컬 테스트

PC와 휴대폰을 같은 Wi-Fi에 연결합니다. HTTPS 주소가 이미 있다면 위 연결 단계부터 진행하면 됩니다. 로컬 서버는 [mkcert](https://github.com/FiloSottile/mkcert#installation)로 Wi-Fi IP 주소에 맞는 인증서를 발급해 실행할 수 있습니다. 아래 `192.168.0.10`을 PC의 Wi-Fi IP로 바꿉니다.

```sh
LAN_IP=192.168.0.10
CERT_DIR=$(mktemp -d)
mkcert -install
mkcert -cert-file "$CERT_DIR/cert.pem" -key-file "$CERT_DIR/key.pem" "$LAN_IP"
uvicorn backend.main:app --host 0.0.0.0 --port 8000 \
  --ssl-certfile "$CERT_DIR/cert.pem" --ssl-keyfile "$CERT_DIR/key.pem"
```

휴대폰에는 `mkcert -CAROOT`가 가리키는 폴더의 `rootCA.pem`을 설치하고 브라우저에서 신뢰하도록 설정합니다. iOS에서는 프로파일 설치 후 **설정 → 일반 → 정보 → 인증서 신뢰 설정**에서 해당 인증서의 완전 신뢰를 켭니다. PC에서 `https://192.168.0.10:8000`을 열어 QR을 표시합니다. [mkcert 모바일 안내](https://github.com/FiloSottile/mkcert#mobile-devices)

휴대폰 카메라는 JPEG 프레임을 암호화된 WebSocket으로 보냅니다. 페어링 세션은 서버 메모리에 있으므로 서버를 워커 하나로 실행하고, HTTPS 프록시를 사용한다면 `/api/camera/`의 WebSocket 연결과 원래 `Host` 헤더를 전달합니다.


## 역할

- 인터랙션 디자인: frontend 화면 쪽
- 영상 분석 (현지): backend/analyze
- 단계 연동: backend/check, frontend/js/sync.js

각자 브랜치에서 작업하고 나중에 main으로 합칩니다.
같이 쓰는 파일을 고칠 때는 미리 말해주세요.
