// VoiceTwin 서버
// - 목소리 등록(Fish Audio 복제) / 텍스트 → 복제 목소리(TTS) / 실시간 대화(WebSocket) / 외부 앱용 API
import express from 'express';
import multer from 'multer';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import { WebSocketServer } from 'ws';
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
const CHAT_MODEL = process.env.GROQ_CHAT_MODEL || 'llama-3.3-70b-versatile';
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
  if (rec) return { role: 'key', keyId: rec.id };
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

const ttsBuffer = (voice, text) =>
  ttsLimit(async () => Buffer.from(await (await fishTTS(voice, text)).arrayBuffer()));

// ---------------- Groq (음성 인식 + 대화 AI) ----------------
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

function systemPrompt(voice) {
  return [
    '너는 사용자와 음성으로 대화하는 AI야. 너의 대답은 복제된 목소리로 소리 내어 읽혀.',
    '규칙: 1~3문장으로 짧고 자연스럽게 말해. 이모지, 마크다운, 목록, 괄호, 특수기호는 쓰지 마.',
    '사람이 말하듯 구어체로, 사용자가 쓰는 언어로 대답해.',
    voice?.persona ? `너의 성격과 말투: ${voice.persona}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function groqChat(messages) {
  need(GROQ_API_KEY, 'GROQ_API_KEY');
  const r = await fetch(`${GROQ_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: CHAT_MODEL, messages, temperature: 0.7, max_tokens: 300 }),
  });
  if (!r.ok) throw upstreamError('Groq 대화 AI', r.status, await r.text());
  const j = await r.json();
  return (j.choices?.[0]?.message?.content || '').trim();
}

async function* groqChatStream(messages, signal) {
  need(GROQ_API_KEY, 'GROQ_API_KEY');
  const r = await fetch(`${GROQ_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: CHAT_MODEL, messages, temperature: 0.7, max_tokens: 300, stream: true }),
    signal,
  });
  if (!r.ok) throw upstreamError('Groq 대화 AI', r.status, await r.text());
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) yield delta;
      } catch {
        /* 무시 */
      }
    }
  }
}

// 스트리밍 중인 답변을 문장 단위로 잘라서, 문장마다 바로 목소리로 만들기 위함
const MIN_CHUNK = 8; // 너무 짧은 문장("네!")은 다음 문장과 합침
export function takeSentences(text, force = false) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!'.!?。！？\n…~'.includes(c)) continue;
    if (c === '.') {
      if (i === text.length - 1 && !force) break; // "3." 다음에 숫자가 올 수도 있으니 기다림
      if (/\d/.test(text[i + 1] || '')) continue; // 3.5 같은 소수점
    }
    const s = text.slice(start, i + 1).trim();
    if (s.length >= MIN_CHUNK) {
      out.push(s);
      start = i + 1;
    }
  }
  let rest = text.slice(start);
  if (!force && rest.length > 120) {
    // 마침표 없이 너무 길면 쉼표/띄어쓰기에서 자름
    const cut = Math.max(rest.lastIndexOf(', '), rest.lastIndexOf(' ', 100));
    if (cut > 20) {
      out.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1);
    }
  }
  if (force && rest.trim()) {
    if (rest.trim().length < MIN_CHUNK && out.length) out[out.length - 1] += ' ' + rest.trim();
    else out.push(rest.trim());
    rest = '';
  }
  return [out, rest];
}

// Groq는 파일 확장자로 형식을 알아보므로 브라우저 녹음 형식에 맞는 이름을 붙임
function fileNameFor(mime = '') {
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'speech.m4a';
  if (mime.includes('ogg')) return 'speech.ogg';
  if (mime.includes('wav')) return 'speech.wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'speech.mp3';
  return 'speech.webm';
}

function cleanForSpeech(t) {
  return t
    .replace(/[*_#`>|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------- Express 앱 ----------------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 8 },
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    passwordRequired: !!APP_PASSWORD,
    fish: !!FISH_API_KEY,
    groq: !!GROQ_API_KEY,
    ttsModel: TTS_MODEL,
    chatModel: CHAT_MODEL,
    sttModel: STT_MODEL,
  });
});

app.post('/api/login', (req, res) => {
  const ok = !APP_PASSWORD || safeEqual(req.body?.password || '', APP_PASSWORD);
  res.status(ok ? 200 : 401).json({ ok });
});

// ----- API 키 관리 (웹 화면 전용) -----
app.get('/api/keys', requireAdmin, (_req, res) => res.json({ keys: store.listKeys() }));
app.post('/api/keys', requireAdmin, (req, res) => res.json(store.createKey(String(req.body?.name || '').slice(0, 40))));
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
app.get('/v1/voices', requireAny, (_req, res) => res.json({ voices: store.listVoices() }));

app.get(
  '/v1/voices/:id',
  requireAny,
  wrap(async (req, res) => {
    const v = store.getVoice(req.params.id);
    if (!v) throw new ApiError(404, '그런 목소리가 없어요');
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
  upload.array('audio', 8),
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
      persona: String(req.body.persona || '').slice(0, 500),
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
  if (typeof req.body.persona === 'string') patch.persona = req.body.persona.slice(0, 500);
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
    const { voice_id, text, format = 'mp3', speed = 1 } = req.body || {};
    const v = store.getVoice(voice_id);
    if (!v) throw new ApiError(404, 'voice_id 에 해당하는 목소리가 없어요');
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

// ----- 한 번 주고받는 대화 (실시간 아닌 간단 버전) -----
app.post(
  '/v1/chat',
  requireAny,
  upload.single('audio'),
  wrap(async (req, res) => {
    const body = req.body || {};
    const v = store.getVoice(body.voice_id);
    if (!v) throw new ApiError(404, 'voice_id 에 해당하는 목소리가 없어요');
    let userText = String(body.text || '').trim();
    if (req.file) userText = (await groqTranscribe(req.file.buffer, req.file.originalname, req.file.mimetype, body.language || 'ko')).text;
    if (!userText) throw new ApiError(400, 'text 또는 audio 를 보내 주세요');

    let history = body.history || [];
    if (typeof history === 'string') {
      try {
        history = JSON.parse(history);
      } catch {
        history = [];
      }
    }
    history = (Array.isArray(history) ? history : [])
      .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .slice(-16);

    const reply = cleanForSpeech(
      await groqChat([{ role: 'system', content: systemPrompt(v) }, ...history, { role: 'user', content: userText }])
    );
    const speak = body.speak !== false && body.speak !== 'false';
    const audio = speak && reply ? await ttsBuffer(v, reply) : null;
    res.json({
      user_text: userText,
      reply_text: reply,
      audio_mime: audio ? 'audio/mpeg' : null,
      audio_base64: audio ? audio.toString('base64') : null,
    });
  })
);

// ----- 오류 응답 -----
app.use((err, _req, res, _next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || '알 수 없는 오류', detail: err.detail });
});

// ---------------- 실시간 대화 WebSocket: /v1/realtime ----------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/v1/realtime', maxPayload: 15 * 1024 * 1024 });

wss.on('connection', (ws) => {
  const st = { auth: null, voice: null, history: [], turn: 0, abort: null };
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  const authTimer = setTimeout(() => {
    if (!st.auth) {
      send({ type: 'error', message: '10초 안에 start 메시지를 보내야 해요' });
      ws.close(4001, 'auth timeout');
    }
  }, 10000);

  function interrupt() {
    st.turn++;
    st.abort?.abort();
    st.abort = null;
  }

  async function runTurn(userText) {
    interrupt(); // 이전 답변이 아직 나오고 있으면 끊음
    const turn = st.turn;
    const ac = new AbortController();
    st.abort = ac;
    const alive = () => turn === st.turn && ws.readyState === 1;

    send({ type: 'thinking', turn });
    st.history.push({ role: 'user', content: userText });
    st.history = st.history.slice(-16);
    const messages = [{ role: 'system', content: systemPrompt(st.voice) }, ...st.history];

    let full = '';
    let pending = '';
    let seq = 0;
    let chain = Promise.resolve();
    const speak = (sentence) => {
      const clean = cleanForSpeech(sentence);
      if (!clean) return;
      const mySeq = seq++;
      const p = ttsBuffer(st.voice, clean).catch((e) => ({ error: e }));
      chain = chain.then(async () => {
        const r = await p;
        if (!alive()) return;
        if (r.error) send({ type: 'error', turn, message: r.error.message });
        else send({ type: 'audio', turn, seq: mySeq, text: clean, mime: 'audio/mpeg', data: r.toString('base64') });
      });
    };

    try {
      for await (const delta of groqChatStream(messages, ac.signal)) {
        if (!alive()) break;
        full += delta;
        pending += delta;
        send({ type: 'reply_delta', turn, text: delta });
        const [ss, rest] = takeSentences(pending, false);
        pending = rest;
        ss.forEach(speak);
      }
      if (alive()) {
        takeSentences(pending, true)[0].forEach(speak);
        await chain;
      }
    } catch (e) {
      if (e.name !== 'AbortError' && alive()) send({ type: 'error', turn, message: e.message });
    }
    if (full.trim()) st.history.push({ role: 'assistant', content: cleanForSpeech(full) });
    if (alive()) send({ type: 'done', turn, text: cleanForSpeech(full) });
  }

  ws.on('message', async (data, isBinary) => {
    try {
      if (isBinary) {
        if (!st.auth) return send({ type: 'error', message: '먼저 start 메시지를 보내 주세요' });
        const buf = Buffer.from(data);
        if (buf.length < 2000) return; // 너무 짧은 소리는 무시
        send({ type: 'transcribing' });
        const { text } = await groqTranscribe(buf, fileNameFor(st.mime), st.mime || 'audio/webm', st.language);
        if (!text || text.length < 2) return send({ type: 'transcript', text: '', empty: true });
        send({ type: 'transcript', text });
        await runTurn(text);
        return;
      }

      const msg = JSON.parse(data.toString());
      if (msg.type === 'start') {
        const auth = whoIs({ password: msg.password, bearer: msg.key });
        if (!auth) {
          send({ type: 'error', message: '인증 실패: key 또는 password 를 확인해 주세요' });
          return ws.close(4001, 'unauthorized');
        }
        const voice = store.getVoice(msg.voice_id);
        if (!voice) {
          send({ type: 'error', message: 'voice_id 에 해당하는 목소리가 없어요' });
          return ws.close(4004, 'voice not found');
        }
        clearTimeout(authTimer);
        st.auth = auth;
        st.voice = msg.persona ? { ...voice, persona: String(msg.persona).slice(0, 500) } : voice;
        st.mime = msg.mime || 'audio/webm';
        st.language = msg.language || 'ko';
        if (Array.isArray(msg.history)) st.history = msg.history.slice(-16);
        send({ type: 'ready', voice: { id: voice.id, name: voice.name } });
        if (msg.greet) runTurn('(대화 시작) 짧게 인사해 줘.');
        return;
      }
      if (!st.auth) return send({ type: 'error', message: '먼저 start 메시지를 보내 주세요' });
      if (msg.type === 'text' && msg.text?.trim()) {
        send({ type: 'transcript', text: msg.text.trim() });
        await runTurn(msg.text.trim());
      } else if (msg.type === 'interrupt') {
        interrupt();
        send({ type: 'interrupted' });
      } else if (msg.type === 'reset') {
        interrupt();
        st.history = [];
        send({ type: 'reset' });
      }
    } catch (e) {
      send({ type: 'error', message: e.message || '오류' });
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    interrupt();
  });
});

server.listen(PORT, () => {
  console.log(`🎙  VoiceTwin 실행 중: http://localhost:${PORT}`);
  if (!APP_PASSWORD) console.warn('⚠️  APP_PASSWORD 가 없어요. 아무나 목소리를 쓸 수 있으니 배포 전에 꼭 설정하세요!');
  if (!FISH_API_KEY) console.warn('⚠️  FISH_API_KEY 가 없어요 (목소리 복제/TTS 안 됨)');
  if (!GROQ_API_KEY) console.warn('⚠️  GROQ_API_KEY 가 없어요 (음성인식/대화 안 됨)');
});
