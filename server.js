// VoiceTwin 서버
// - 목소리 등록(Fish Audio 복제) / 텍스트 → 복제 목소리(TTS) / 외부 앱용 API
import express from 'express';
import multer from 'multer';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import * as store from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------- 설정 (Railway Variables 에 넣는 값) ----------------
const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const FISH_API_KEY = process.env.FISH_API_KEY || '';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const FISH_BASE = (process.env.FISH_BASE || 'https://api.fish.audio').replace(/\/$/, '');
const GROQ_BASE = (process.env.GROQ_BASE || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
const TTS_MODEL = process.env.FISH_TTS_MODEL || 's3-pro-free'; // 무료(테스트용). 실서비스는 s3-pro
const STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const TTS_CONCURRENCY = Number(process.env.TTS_CONCURRENCY || 3); // Fish 종량제는 동시 5개까지

// ---------------- 공통 도구 ----------------
class ApiError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

function upstreamError(service, status, bodyText) {
  let msg = `${service} 오류 (${status})`;
  if (status === 401 || status === 403) msg = `${service} API 키가 틀렸거나 권한이 없어요`;
  else if (status === 402) msg = `${service} 잔액이 부족해요 (충전 필요)`;
  else if (status === 429) msg = `${service} 사용량 한도에 걸렸어요. 잠시 후 다시 해 주세요`;
  else if (status === 404) msg = `${service}에서 찾을 수 없어요 (목소리 모델이 지워졌을 수 있어요)`;
  return new ApiError(status >= 500 ? 502 : status === 429 ? 429 : 400, msg, String(bodyText || '').slice(0, 500));
}

function need(key, name) {
  if (!key) throw new ApiError(500, `서버에 ${name} 가 설정되지 않았어요 (Railway Variables 확인)`);
}

// 동시에 너무 많은 TTS 요청을 보내지 않도록 제한
function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}
const ttsLimit = limiter(TTS_CONCURRENCY);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// 누가 부르는지 확인: 웹 화면(비밀번호) = admin, 다른 앱(API 키) = key
function whoIs({ password, bearer }) {
  if (!APP_PASSWORD) return { role: 'admin' }; // 비밀번호 미설정 = 개발 모드
  if (password && safeEqual(password, APP_PASSWORD)) return { role: 'admin' };
  const rec = store.checkKey(bearer);
  if (rec) return { role: 'key', keyId: rec.id, allVoices: rec.allVoices !== false, voiceIds: rec.voiceIds || [] };
  return null;
}
function reqAuth(req) {
  return whoIs({
    password: req.get('x-app-password'),
    bearer: (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim(),
  });
}
const requireAny = (req, _res, next) => {
  req.auth = reqAuth(req);
  if (!req.auth) return next(new ApiError(401, '인증이 필요해요: Authorization: Bearer vt_... 헤더를 넣어 주세요'));
  next();
};
const requireAdmin = (req, _res, next) => {
  req.auth = reqAuth(req);
  if (req.auth?.role !== 'admin') return next(new ApiError(401, '앱 비밀번호가 필요해요'));
  next();
};

// 이 요청자가 그 목소리를 쓸 수 있나? (웹 화면=전부, API 키=키에 정해 둔 목소리만)
const canUseVoice = (auth, id) => auth?.role === 'admin' || auth?.allVoices || auth?.voiceIds?.includes(id);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------- Fish Audio (목소리 복제 + TTS) ----------------
async function fishCreateModel({ title, files, texts }) {
  need(FISH_API_KEY, 'FISH_API_KEY');
  const fd = new FormData();
  fd.append('type', 'tts');
  fd.append('title', title);
  fd.append('visibility', 'private');
  fd.append('train_mode', 'fast');
  fd.append('enhance_audio_quality', 'true');
  for (const f of files) {
    fd.append('voices', new Blob([f.buffer], { type: f.mimetype || 'audio/wav' }), f.originalname || 'voice.wav');
  }
  // 대본(텍스트)은 모든 파일에 다 있을 때만 보냄 (개수가 맞아야 함)
  if (texts && texts.length === files.length && texts.every((t) => t && t.trim())) {
    for (const t of texts) fd.append('texts', t.trim());
  }
  const r = await fetch(`${FISH_BASE}/model`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${FISH_API_KEY}` },
    body: fd,
  });
  if (!r.ok) throw upstreamError('Fish Audio', r.status, await r.text());
  return r.json();
}

async function fishGetModel(id) {
  const r = await fetch(`${FISH_BASE}/model/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${FISH_API_KEY}` },
  });
  if (!r.ok) throw upstreamError('Fish Audio', r.status, await r.text());
  return r.json();
}

async function fishDeleteModel(id) {
  const r = await fetch(`${FISH_BASE}/model/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${FISH_API_KEY}` },
  });
  return r.ok;
}

async function fishTTS(voice, text, { format = 'mp3', speed = 1 } = {}) {
  need(FISH_API_KEY, 'FISH_API_KEY');
  const r = await fetch(`${FISH_BASE}/v1/tts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${FISH_API_KEY}`,
      'Content-Type': 'application/json',
      model: TTS_MODEL,
    },
    body: JSON.stringify({
      text,
      reference_id: voice.fishModelId,
      format,
      mp3_bitrate: 128,
      normalize: true,
      latency: 'balanced',
      prosody: { speed: Math.min(2, Math.max(0.5, Number(speed) || 1)), volume: 0 },
    }),
  });
  if (!r.ok) throw upstreamError('Fish Audio', r.status, await r.text());
  return r;
}

// ---------------- Groq (음성 인식: 대본 받아쓰기, 말 속도 분석) ----------------
async function groqTranscribe(buffer, filename, mimetype, language = 'ko') {
  need(GROQ_API_KEY, 'GROQ_API_KEY');
  const fd = new FormData();
  const name = filename && /\.[a-z0-9]{2,4}$/i.test(filename) ? filename : fileNameFor(mimetype);
  fd.append('file', new Blob([buffer], { type: mimetype || 'audio/webm' }), name);
  fd.append('model', STT_MODEL);
  fd.append('response_format', 'verbose_json');
  fd.append('temperature', '0');
  if (language && language !== 'auto') fd.append('language', language);
  const r = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    body: fd,
  });
  if (!r.ok) throw upstreamError('Groq 음성인식', r.status, await r.text());
  const j = await r.json();
  return { text: (j.text || '').trim(), duration: j.duration ?? null, language: j.language ?? language };
}

// Groq는 파일 확장자로 형식을 알아보므로 브라우저 녹음 형식에 맞는 이름을 붙임
function fileNameFor(mime = '') {
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'speech.m4a';
  if (mime.includes('ogg')) return 'speech.ogg';
  if (mime.includes('wav')) return 'speech.wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'speech.mp3';
  return 'speech.webm';
}

// ---------------- Express 앱 ----------------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 24 },
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    passwordRequired: !!APP_PASSWORD,
    fish: !!FISH_API_KEY,
    groq: !!GROQ_API_KEY,
    ttsModel: TTS_MODEL,
    sttModel: STT_MODEL,
  });
});

app.post('/api/login', (req, res) => {
  const ok = !APP_PASSWORD || safeEqual(req.body?.password || '', APP_PASSWORD);
  res.status(ok ? 200 : 401).json({ ok });
});

// ----- API 키 관리 (웹 화면 전용) -----
app.get('/api/keys', requireAdmin, (_req, res) => res.json({ keys: store.listKeys() }));
app.post('/api/keys', requireAdmin, (req, res, next) => {
  // voice_ids 가 배열이면 그 목소리만 쓰는 키, 없으면 모든 목소리용 키
  let ids = null;
  if (Array.isArray(req.body?.voice_ids)) {
    ids = [...new Set(req.body.voice_ids.map(String))];
    if (!ids.length) return next(new ApiError(400, '쓸 수 있는 목소리를 하나 이상 골라 주세요'));
    if (ids.some((id) => !store.getVoice(id))) return next(new ApiError(400, '없는 목소리가 섞여 있어요'));
  }
  res.json(store.createKey(String(req.body?.name || '').slice(0, 40), ids));
});
app.delete('/api/keys/:id', requireAdmin, (req, res) => res.json({ ok: store.removeKey(req.params.id) }));

// ----- 음성 → 텍스트 -----
app.post(
  '/v1/transcribe',
  requireAny,
  upload.single('audio'),
  wrap(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'audio 파일을 보내 주세요 (multipart, 필드 이름: audio)');
    const out = await groqTranscribe(req.file.buffer, req.file.originalname, req.file.mimetype, req.body.language || 'ko');
    res.json(out);
  })
);

// ----- 목소리 목록/등록/수정/삭제 -----
app.get('/v1/voices', requireAny, (req, res) =>
  res.json({ voices: store.listVoices().filter((v) => canUseVoice(req.auth, v.id)) })
);

app.get(
  '/v1/voices/:id',
  requireAny,
  wrap(async (req, res) => {
    const v = store.getVoice(req.params.id);
    if (!v) throw new ApiError(404, '그런 목소리가 없어요');
    if (!canUseVoice(req.auth, v.id)) throw new ApiError(403, '이 키로는 쓸 수 없는 목소리예요');
    if (v.state !== 'trained' && FISH_API_KEY) {
      try {
        const m = await fishGetModel(v.fishModelId);
        if (m.state && m.state !== v.state) store.updateVoice(v.id, { state: m.state });
      } catch {
        /* 상태 확인 실패는 무시 */
      }
    }
    res.json(store.publicVoice(store.getVoice(v.id)));
  })
);

app.post(
  '/v1/voices',
  requireAdmin,
  upload.array('audio', 24),
  wrap(async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) throw new ApiError(400, '목소리 이름을 적어 주세요');
    if (req.body.consent !== 'true')
      throw new ApiError(400, '본인 목소리이거나, 목소리 주인에게 동의를 받았다는 확인이 필요해요');
    const files = req.files || [];
    if (!files.length) throw new ApiError(400, '녹음 파일이 최소 1개 필요해요');

    let texts = [];
    try {
      texts = JSON.parse(req.body.texts || '[]');
    } catch {
      texts = [];
    }
    // 대본이 없는 파일은 Groq로 받아써서 발음 정확도를 높임
    if (GROQ_API_KEY) {
      texts = await Promise.all(
        files.map(async (f, i) => {
          if (texts[i] && String(texts[i]).trim()) return String(texts[i]);
          try {
            return (await groqTranscribe(f.buffer, f.originalname, f.mimetype)).text;
          } catch {
            return '';
          }
        })
      );
    }

    let analysis = null;
    try {
      analysis = JSON.parse(req.body.analysis || 'null');
    } catch {
      analysis = null;
    }

    const model = await fishCreateModel({ title: `VoiceTwin - ${name}`, files, texts });
    const voice = store.addVoice({
      id: store.newId('voice'),
      name,
      fishModelId: model._id || model.id,
      state: model.state || 'created',
      analysis,
      sampleCount: files.length,
      consent: { confirmed: true, at: new Date().toISOString() },
      createdAt: new Date().toISOString(),
    });
    res.json(store.publicVoice(voice));
  })
);

app.patch('/v1/voices/:id', requireAdmin, (req, res, next) => {
  const patch = {};
  if (typeof req.body.name === 'string') patch.name = req.body.name.trim().slice(0, 40);
  const v = store.updateVoice(req.params.id, patch);
  if (!v) return next(new ApiError(404, '그런 목소리가 없어요'));
  res.json(store.publicVoice(v));
});

app.delete(
  '/v1/voices/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const v = store.getVoice(req.params.id);
    if (!v) throw new ApiError(404, '그런 목소리가 없어요');
    if (FISH_API_KEY) await fishDeleteModel(v.fishModelId).catch(() => false);
    store.removeVoice(v.id);
    res.json({ ok: true });
  })
);

// ----- 텍스트 → 복제 목소리 -----
app.post(
  '/v1/tts',
  requireAny,
  wrap(async (req, res) => {
    const { text, format = 'mp3', speed = 1 } = req.body || {};
    let voice_id = req.body?.voice_id;
    // 목소리가 딱 하나로 정해진 키는 voice_id 를 안 보내도 그 목소리로 읽어 줌
    if (!voice_id && req.auth.role === 'key' && !req.auth.allVoices && req.auth.voiceIds.length === 1) voice_id = req.auth.voiceIds[0];
    if (!voice_id) throw new ApiError(400, 'voice_id 를 보내 주세요 (GET /v1/voices 에서 확인할 수 있어요)');
    const v = store.getVoice(voice_id);
    if (!v) throw new ApiError(404, 'voice_id 에 해당하는 목소리가 없어요');
    if (!canUseVoice(req.auth, v.id)) throw new ApiError(403, '이 키로는 쓸 수 없는 목소리예요');
    const t = String(text || '').trim();
    if (!t) throw new ApiError(400, 'text 를 보내 주세요');
    if (t.length > 3000) throw new ApiError(400, 'text 는 3000자까지만 돼요');
    if (!['mp3', 'wav', 'opus'].includes(format)) throw new ApiError(400, 'format 은 mp3, wav, opus 중 하나');
    const r = await ttsLimit(() => fishTTS(v, t, { format, speed }));
    const types = { mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/ogg' };
    res.setHeader('Content-Type', types[format]);
    res.setHeader('Content-Disposition', `inline; filename="voicetwin.${format}"`);
    Readable.fromWeb(r.body).pipe(res);
  })
);

// ----- 오류 응답 -----
app.use((err, _req, res, _next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || '알 수 없는 오류', detail: err.detail });
});

const server = http.createServer(app);

server.listen(PORT, () => {
  console.log(`🎙  VoiceTwin 실행 중: http://localhost:${PORT}`);
  if (!APP_PASSWORD) console.warn('⚠️  APP_PASSWORD 가 없어요. 아무나 목소리를 쓸 수 있으니 배포 전에 꼭 설정하세요!');
  if (!FISH_API_KEY) console.warn('⚠️  FISH_API_KEY 가 없어요 (목소리 복제/TTS 안 됨)');
  if (!GROQ_API_KEY) console.warn('⚠️  GROQ_API_KEY 가 없어요 (받아쓰기·말 속도 분석 안 됨)');
});
