// npm test : 가짜 Fish/Groq 서버를 띄우고 VoiceTwin 서버의 모든 API를 검사
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';
import WebSocket from 'ws';
import { startMock } from './mock-upstream.js';

const MOCK = 4811, APP = 4812, BASE = `http://localhost:${APP}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-'));
const { server: mock, log } = await startMock(MOCK);

const app = spawn(process.execPath, ['server.js'], {
  env: {
    ...process.env, PORT: APP, DATA_DIR: dataDir, APP_PASSWORD: 'pw123',
    FISH_API_KEY: 'fish-test', GROQ_API_KEY: 'groq-test',
    FISH_BASE: `http://localhost:${MOCK}`, GROQ_BASE: `http://localhost:${MOCK}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let appLog = '';
app.stdout.on('data', (d) => (appLog += d));
app.stderr.on('data', (d) => (appLog += d));
for (let i = 0; i < 50; i++) {
  try { await fetch(BASE + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
}

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('✓', name); }
  catch (e) { console.log('✗', name, '\n ', e.message); process.exitCode = 1; }
}
const admin = { 'x-app-password': 'pw123' };
const wav = Buffer.alloc(48000, 1);

let key, voiceId;

await t('health', async () => {
  const j = await (await fetch(BASE + '/api/health')).json();
  assert.equal(j.passwordRequired, true);
  assert.equal(j.ttsModel, 's3-pro-free');
});
await t('login 틀린/맞는 비밀번호', async () => {
  assert.equal((await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"x"}' })).status, 401);
  assert.equal((await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"pw123"}' })).status, 200);
});
await t('인증 없으면 401', async () => {
  assert.equal((await fetch(BASE + '/v1/voices')).status, 401);
});
await t('API 키 만들기/목록 (해시만 저장)', async () => {
  const k = await (await fetch(BASE + '/api/keys', { method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{"name":"디베이토"}' })).json();
  assert.match(k.key, /^vt_/);
  key = k.key;
  const db = fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8');
  assert.ok(!db.includes(key), '원본 키가 파일에 저장되면 안 됨');
  const { keys } = await (await fetch(BASE + '/api/keys', { headers: admin })).json();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].hash, undefined);
});
await t('API 키로는 키 관리 불가', async () => {
  assert.equal((await fetch(BASE + '/api/keys', { headers: { Authorization: 'Bearer ' + key } })).status, 401);
});
await t('동의 없으면 목소리 등록 거절', async () => {
  const fd = new FormData();
  fd.append('name', '테스트');
  fd.append('consent', 'false');
  fd.append('audio', new Blob([wav], { type: 'audio/wav' }), 'a.wav');
  const r = await fetch(BASE + '/v1/voices', { method: 'POST', headers: admin, body: fd });
  assert.equal(r.status, 400);
});
await t('목소리 등록 (대본 자동 받아쓰기 + Fish 모델 생성)', async () => {
  const fd = new FormData();
  fd.append('name', '한겸');
  fd.append('consent', 'true');
  fd.append('persona', '밝은 말투');
  fd.append('texts', JSON.stringify(['첫 문장', '']));
  fd.append('analysis', JSON.stringify({ pitchMedianHz: 140, register: '낮은 음역' }));
  fd.append('audio', new Blob([wav], { type: 'audio/wav' }), 'a.wav');
  fd.append('audio', new Blob([wav], { type: 'audio/wav' }), 'b.wav');
  const r = await fetch(BASE + '/v1/voices', { method: 'POST', headers: admin, body: fd });
  const v = await r.json();
  assert.equal(r.status, 200, JSON.stringify(v));
  assert.equal(v.state, 'trained');
  assert.equal(v.fishModelId, undefined, 'Fish 모델 id는 숨김');
  voiceId = v.id;
  const call = log.find((l) => l.url === '/model');
  const s = call.body.toString('latin1');
  assert.equal((s.match(/name="voices"/g) || []).length, 2);
  assert.equal((s.match(/name="texts"/g) || []).length, 2);
  assert.ok(s.includes('private'));
});
await t('API 키로 목소리 목록', async () => {
  const { voices } = await (await fetch(BASE + '/v1/voices', { headers: { Authorization: 'Bearer ' + key } })).json();
  assert.equal(voices[0].name, '한겸');
});
await t('API 키로는 목소리 등록 불가', async () => {
  const r = await fetch(BASE + '/v1/voices', { method: 'POST', headers: { Authorization: 'Bearer ' + key } });
  assert.equal(r.status, 401);
});
await t('TTS 스트리밍', async () => {
  const r = await fetch(BASE + '/v1/tts', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ voice_id: voiceId, text: '안녕하세요', speed: 1.2 }) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/mpeg');
  assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'ID3FAKEMP3:안녕하세요');
  const call = log.filter((l) => l.url === '/v1/tts').pop();
  assert.equal(call.headers.model, 's3-pro-free');
  assert.equal(JSON.parse(call.body).prosody.speed, 1.2);
});
await t('TTS 없는 목소리 → 404', async () => {
  const r = await fetch(BASE + '/v1/tts', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: '{"voice_id":"nope","text":"a"}' });
  assert.equal(r.status, 404);
});
await t('받아쓰기', async () => {
  const fd = new FormData();
  fd.append('audio', new Blob([wav], { type: 'audio/webm' }), 'blob');
  const j = await (await fetch(BASE + '/v1/transcribe', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd })).json();
  assert.equal(j.text, '안녕 오늘 기분 어때?');
  const call = log.filter((l) => l.url === '/audio/transcriptions').pop();
  assert.ok(call.body.toString('latin1').includes('filename="speech.webm"'), '확장자 붙여서 보냄');
});
await t('chat (텍스트 → 답 + 목소리)', async () => {
  const j = await (await fetch(BASE + '/v1/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ voice_id: voiceId, text: '안녕?' }) })).json();
  assert.ok(j.reply_text.startsWith('나는 아주 좋아'));
  assert.ok(Buffer.from(j.audio_base64, 'base64').toString().startsWith('ID3FAKEMP3:'));
  const sys = JSON.parse(log.filter((l) => l.url === '/chat/completions').pop().body).messages[0].content;
  assert.ok(sys.includes('밝은 말투'), '목소리 말투가 프롬프트에 들어감');
});
await t('chat (녹음 파일)', async () => {
  const fd = new FormData();
  fd.append('voice_id', voiceId);
  fd.append('speak', 'false');
  fd.append('audio', new Blob([wav], { type: 'audio/mp4' }), 'blob');
  const j = await (await fetch(BASE + '/v1/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd })).json();
  assert.equal(j.user_text, '안녕 오늘 기분 어때?');
  assert.equal(j.audio_base64, null);
});

function wsSession(start, after) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${APP}/v1/realtime`);
    const msgs = [];
    ws.on('open', () => ws.send(JSON.stringify(start)));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      msgs.push(m);
      if (m.type === 'ready') after(ws);
      if (m.type === 'done' || (m.type === 'error' && !start.expectError === false)) { ws.close(); resolve(msgs); }
    });
    ws.on('close', () => resolve(msgs));
    ws.on('error', reject);
    setTimeout(() => { ws.close(); resolve(msgs); }, 5000);
  });
}

await t('실시간: 잘못된 키 거절', async () => {
  const msgs = await wsSession({ type: 'start', key: 'vt_wrong', voice_id: voiceId }, () => {});
  assert.equal(msgs[0].type, 'error');
});
await t('실시간: 글 → 답 조각 + 문장별 목소리 순서대로', async () => {
  const msgs = await wsSession({ type: 'start', key, voice_id: voiceId }, (ws) => ws.send(JSON.stringify({ type: 'text', text: '안녕?' })));
  const types = msgs.map((m) => m.type);
  assert.ok(types.includes('reply_delta'));
  const audios = msgs.filter((m) => m.type === 'audio');
  const texts = audios.map((a) => a.text);
  assert.deepEqual(audios.map((a) => a.seq), audios.map((_, i) => i));
  assert.ok(audios.length >= 2, '문장마다 따로 목소리: ' + JSON.stringify(texts));
  assert.ok(texts.some((x) => x.includes('3.5시간')), '소수점에서 자르지 않음: ' + JSON.stringify(texts));
  assert.equal(msgs.at(-1).type, 'done');
});
await t('실시간: 녹음(바이너리) → 받아쓰기 → 답', async () => {
  const msgs = await wsSession({ type: 'start', key, voice_id: voiceId, mime: 'audio/mp4' }, (ws) => ws.send(Buffer.alloc(5000, 3)));
  assert.equal(msgs.find((m) => m.type === 'transcript').text, '안녕 오늘 기분 어때?');
  assert.ok(msgs.some((m) => m.type === 'audio'));
  const call = log.filter((l) => l.url === '/audio/transcriptions').pop();
  assert.ok(call.body.toString('latin1').includes('filename="speech.m4a"'));
});
await t('실시간: 비밀번호(웹 화면)로도 접속', async () => {
  const msgs = await wsSession({ type: 'start', password: 'pw123', voice_id: voiceId }, (ws) => ws.send(JSON.stringify({ type: 'text', text: 'hi' })));
  assert.ok(msgs.some((m) => m.type === 'done'));
});
await t('웹 화면 파일 제공', async () => {
  for (const f of ['/', '/app.js', '/analysis.js', '/style.css']) assert.equal((await fetch(BASE + f)).status, 200, f);
});
await t('목소리 삭제', async () => {
  const r = await fetch(BASE + '/v1/voices/' + voiceId, { method: 'DELETE', headers: admin });
  assert.equal(r.status, 200);
  assert.ok(log.some((l) => l.method === 'DELETE' && l.url === '/model/fishmodel123'));
});

console.log(`\n${passed}개 통과`);
app.kill();
mock.close();
if (process.exitCode) console.log(appLog);
