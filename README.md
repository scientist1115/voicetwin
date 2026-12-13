# VoiceTwin 🎙🌱 내 목소리 쌍둥이

목소리를 녹음하면 **분석**하고, **똑같이 흉내 내는 복제 목소리**를 만들어요.
만든 목소리는

- **말하기**: 글을 쓰면 그 목소리로 읽어 줌
- **실시간 대화**: 말을 걸면 AI가 알아듣고 그 목소리로 대답
- **API**: 디베이토·키위펀드 같은 다른 앱에서 불러 쓰기

에 쓸 수 있어요.

| 하는 일 | 쓰는 서비스 | 비용 |
|---|---|---|
| 목소리 복제 + 말하기(TTS) | Fish Audio | `s3-pro-free` 모델은 무료(테스트용 공정 사용 한도), `s3-pro`는 UTF-8 100만 바이트당 $15 (한글 1자 = 3바이트, 약 33만 자) |
| 받아쓰기(음성→글) | Groq `whisper-large-v3-turbo` | 무료 한도 안에서 0원 |
| 대화 AI | Groq `llama-3.3-70b-versatile` | 무료 한도 안에서 0원 |
| 목소리 분석(음높이·억양·속도·녹음 품질) | 브라우저에서 직접 계산 | 0원 |

---

## 1. 키 준비

1. **Fish Audio API 키**: https://fish.audio 가입 → Developers(API) → API Keys에서 만들기
2. **Groq API 키**: 이미 쓰고 있는 `gsk_...` 키 (https://console.groq.com/keys)
3. **APP_PASSWORD**: 웹 화면에 들어갈 때 쓸 비밀번호 (직접 정하기)

## 2. 내 컴퓨터에서 실행

```bash
cd voicetwin
npm install
FISH_API_KEY=여기에_피시키 GROQ_API_KEY=gsk_여기에 APP_PASSWORD=비밀번호 npm start
```

크롬에서 http://localhost:3000 열기. (마이크는 localhost 또는 https 주소에서만 돼요)

## 3. Railway 배포 (지금까지 하던 방식)

1. 이 폴더를 GitHub에 올리고 Railway에서 **New Project → Deploy from GitHub repo**
2. **Variables** 탭에 넣기

   | 이름 | 값 |
   |---|---|
   | `APP_PASSWORD` | 정한 비밀번호 (꼭!) |
   | `FISH_API_KEY` | Fish Audio 키 |
   | `GROQ_API_KEY` | `gsk_...` |
   | `DATA_DIR` | `/data` |
   | `FISH_TTS_MODEL` | (선택) 무료 `s3-pro-free`가 기본. 실서비스는 `s3-pro` |

3. 서비스에서 **Volume 추가 → Mount path `/data`**
   → 이걸 안 하면 재배포할 때마다 등록한 목소리 목록과 API 키가 사라져요.
4. **Settings → Networking → Generate Domain** 으로 주소 만들기 (https라서 마이크 됨)

## 4. 사용 순서

1. **목소리 등록**: 이름 쓰고 동의 체크 → 문장 5개를 하나씩 녹음(빨간 버튼 누르고 읽고 다시 누르기) → 오른쪽에 분석 결과 확인 → **목소리 복제하기**
   - 30초~1분, 조용한 곳, 평소 말투가 제일 비슷하게 나와요
   - 분석 카드에 "잡음이 있어요"가 뜨면 다시 녹음하기
2. **말하기**: 글 쓰고 "이 목소리로 읽기" → 들어보고 mp3로 내려받기
3. **실시간 대화**: 마이크 버튼 → 말하고 잠깐 멈추면 자동으로 보내짐 → 복제 목소리로 대답. AI가 말할 때 끼어들면 멈추고 들어요. **이어폰 추천**
4. **API**: 키 만들기 → 다른 앱 서버에 넣고 사용 (화면에 복사용 예시 코드 있음)

## 5. API 요약

모든 요청에 `Authorization: Bearer vt_...` 헤더.

| 메서드 | 주소 | 하는 일 |
|---|---|---|
| GET | `/v1/voices` | 목소리 목록 |
| POST | `/v1/tts` | `{voice_id, text, speed?, format?}` → mp3 |
| POST | `/v1/chat` | `{voice_id, text 또는 audio 파일, history?}` → `{user_text, reply_text, audio_base64}` |
| POST | `/v1/transcribe` | multipart `audio` → `{text}` |
| WS | `/v1/realtime` | 실시간 대화 (start → 녹음 바이너리 → transcript / reply_delta / audio / done) |

목소리 등록·삭제와 키 관리는 웹 화면(비밀번호)에서만 돼요. API 키로는 목소리를 **쓰기만** 할 수 있어요.

## 6. 테스트

```bash
npm test
```

가짜 Fish/Groq 서버를 띄워서 API 20개 항목(인증, 등록, TTS, 대화, 실시간 WebSocket, 삭제)을 검사해요. 진짜 키는 필요 없어요.

## 7. 지켜야 할 것

- **본인 목소리**이거나 **주인이 동의한 목소리**만 등록하기. 녹음 대본 1번 문장이 동의 문장이에요.
- 복제 목소리로 다른 사람인 척 전화·메시지를 보내는 건 사기·명예훼손이 될 수 있어요.
- API 키와 `APP_PASSWORD`는 GitHub에 올리지 말고 Railway Variables에만 넣기.

## 파일 구조

```
server.js          서버 (Fish Audio, Groq 연결, API, 실시간 WebSocket)
store.js           목소리 목록·API 키 저장 (DATA_DIR/db.json, 키는 해시로만 저장)
public/index.html  화면
public/app.js      화면 동작 (녹음, 말하기, 실시간 대화, API 키)
public/analysis.js 목소리 분석(음높이·억양·속도·품질) + WAV 변환
test/              자동 테스트
```
