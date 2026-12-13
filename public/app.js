// VoiceTwin 웹 화면
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* 저장 불가 환경 */ } },
};

const S = {
  pw: store.get('vt_pw') || '',
  health: null,
  voices: [],
  takes: [], // { key, label, wav, analysis, transcript, duration, url }
  recording: null, // { key, rec, stream, startedAt, timer }
};

// ---------------- 공통 ----------------
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = 'toast'), err ? 4200 : 2400);
}

async function api(path, { method = 'GET', json, form } = {}) {
  const headers = { 'x-app-password': S.pw };
  let body;
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(path, { method, headers, body });
  if (res.status === 401 && S.health?.passwordRequired) showLogin();
  if (!res.ok) {
    let msg = `오류 (${res.status})`;
    try { msg = (await res.json()).error || msg; } catch { /* */ }
    throw new Error(msg);
  }
  return res;
}

function busy(btn, on) {
  btn.classList.toggle('loading', on);
  btn.disabled = on;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('복사했어요'); }
  catch { toast('복사가 안 돼요. 직접 선택해서 복사해 주세요', true); }
}

let audioCtx;
const getCtx = () => (audioCtx ||= new (window.AudioContext || window.webkitAudioContext)());

// ---------------- 탭 ----------------
document.querySelectorAll('.tab').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-page').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'api') { renderDocs(); loadKeys(); }
  })
);

// ---------------- 로그인 / 상태 ----------------
function showLogin() { $('#login').classList.remove('hidden'); setTimeout(() => $('#loginPw').focus(), 50); }
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('#loginPw').value;
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
  if (!r.ok) return toast('비밀번호가 틀렸어요', true);
  S.pw = pw;
  store.set('vt_pw', pw);
  $('#login').classList.add('hidden');
  loadVoices();
});

async function init() {
  S.health = await (await fetch('/api/health')).json();
  const h = S.health;
  $('#chips').innerHTML = [
    `<span class="chip ${h.fish ? 'on' : 'off'}"><span class="dot"></span>Fish Audio${h.ttsModel === 's3-pro-free' ? ' · 무료 모델' : ''}</span>`,
    `<span class="chip ${h.groq ? 'on' : 'off'}"><span class="dot"></span>Groq</span>`,
  ].join('');
  const warn = [];
  if (!h.passwordRequired) warn.push('APP_PASSWORD 가 설정되지 않아서 누구나 들어올 수 있어요. 배포했다면 Railway Variables 에 꼭 넣어 주세요.');
  if (!h.fish) warn.push('FISH_API_KEY 가 없어서 목소리 복제·말하기가 안 돼요.');
  if (!h.groq) warn.push('GROQ_API_KEY 가 없어서 받아쓰기·실시간 대화가 안 돼요.');
  if (warn.length) { $('#banner').innerHTML = warn.map(esc).join('<br>'); $('#banner').classList.remove('hidden'); }

  if (h.passwordRequired) {
    const ok = S.pw && (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: S.pw }) })).ok;
    if (!ok) return showLogin();
  }
  loadVoices();
}

// ================= 1. 목소리 등록 =================
const SCRIPTS = [
  (n) => `저는 ${n || '○○○'}입니다. 이 녹음은 제 목소리이고, 인공지능으로 제 목소리를 복제하는 것에 동의합니다.`,
  () => '오늘 아침에는 하늘이 맑아서, 창문을 활짝 열고 따뜻한 차를 한 잔 마셨어요.',
  () => '혹시 내일 시간 괜찮으면, 학교 끝나고 같이 도서관 가서 과제 할래?',
  () => '와, 진짜 대박이다! 이걸 우리가 직접 만들었다니 믿기지가 않아.',
  () => '숫자는 하나, 둘, 셋, 넷, 다섯. 영어로는 one, two, three, four, five라고 말해요.',
];

const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function renderScripts() {
  const name = $('#voiceName').value.trim();
  $('#scripts').innerHTML = SCRIPTS.map((fn, i) => {
    const key = 's' + i;
    const take = S.takes.find((t) => t.key === key);
    const rec = S.recording?.key === key;
    const meta = rec
      ? `<div class="meta" id="recMeta">녹음 중… 0초 (다 읽으면 다시 누르세요)</div>`
      : take
        ? `<div class="meta">${take.duration.toFixed(1)}초 녹음됨${take.transcript ? ' · 들린 말: “' + esc(take.transcript) + '”' : take.transcribing ? ' · 받아쓰는 중…' : ''}</div>`
        : '';
    return `<div class="script ${take ? 'done' : ''} ${rec ? 'recording' : ''}">
      <span class="idx">${i + 1}</span>
      <div><div class="say">${esc(fn(name))}</div>${meta}</div>
      <div class="actions">
        ${take && !rec ? `<button class="icon-btn" data-play="${key}" title="들어보기">${ICON_PLAY}</button><button class="icon-btn" data-del="${key}" title="지우기">${ICON_X}</button>` : ''}
        <button class="rec-btn ${rec ? 'on' : ''}" data-rec="${key}" title="${rec ? '녹음 끝내기' : '녹음하기'}"><span class="core"></span></button>
      </div>
    </div>`;
  }).join('');

  $('#uploadList').innerHTML = S.takes
    .filter((t) => t.key.startsWith('f'))
    .map((t) => `<div class="upload-item"><span>📎 ${esc(t.label)} · ${t.duration.toFixed(1)}초${t.transcribing ? ' · 받아쓰는 중…' : ''}</span>
      <span class="row"><button class="icon-btn" data-play="${t.key}">${ICON_PLAY}</button><button class="icon-btn" data-del="${t.key}">${ICON_X}</button></span></div>`)
    .join('');

  const total = S.takes.reduce((a, t) => a + t.duration, 0);
  $('#meterFill').style.width = Math.min(100, (total / 45) * 100) + '%';
  $('#meterText').textContent = `녹음 ${total.toFixed(0)}초`;
  updateCloneBtn();
}

function updateCloneBtn() {
  const total = S.takes.reduce((a, t) => a + t.duration, 0);
  const name = $('#voiceName').value.trim();
  const consent = $('#consent').checked;
  const missing = [];
  if (!name) missing.push('이름');
  if (!consent) missing.push('동의 확인');
  if (total < 10) missing.push(`녹음 ${Math.ceil(10 - total)}초 더`);
  $('#cloneBtn').disabled = missing.length > 0 || !!S.recording;
  $('#cloneHint').textContent = missing.length
    ? '필요한 것: ' + missing.join(', ')
    : total < 30 ? '지금도 되지만, 30초 이상 녹음하면 더 비슷해져요' : '준비됐어요!';
}

$('#voiceName').addEventListener('input', renderScripts);
$('#consent').addEventListener('change', updateCloneBtn);

$('#scripts').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.rec) toggleRecord(b.dataset.rec);
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.play) {
    const t = S.takes.find((x) => x.key === b.dataset.play);
    if (t) new Audio(t.url).play();
  }
  if (b.dataset.del) {
    const t = S.takes.find((x) => x.key === b.dataset.del);
    if (t) URL.revokeObjectURL(t.url);
    S.takes = S.takes.filter((x) => x.key !== b.dataset.del);
    renderScripts();
    renderAnalysis();
  }
});

function pickMime() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

async function toggleRecord(key) {
  if (S.recording) {
    const wasKey = S.recording.key;
    S.recording.rec.stop();
    if (wasKey === key) return;
  }
  if (!window.MediaRecorder) return toast('이 브라우저는 녹음을 지원하지 않아요 (크롬을 써 주세요)', true);
  let stream;
  try {
    // 복제용 녹음은 원래 목소리 그대로 (소리 보정 끔)
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
  } catch {
    return toast('마이크를 쓸 수 없어요. 브라우저 마이크 권한을 허용해 주세요', true);
  }
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(S.recording?.timer);
    S.recording = null;
    renderScripts();
    const blob = new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' });
    await addTake(key, `문장 ${Number(key.slice(1)) + 1}`, blob);
  };
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const s = (Date.now() - startedAt) / 1000;
    const m = $('#recMeta');
    if (m) m.textContent = `녹음 중… ${s.toFixed(0)}초 (다 읽으면 다시 누르세요)`;
    if (s > 30) rec.state === 'recording' && rec.stop();
  }, 250);
  S.recording = { key, rec, startedAt, timer };
  rec.start();
  renderScripts();
}

$('#fileInput').addEventListener('change', async (e) => {
  for (const f of e.target.files) {
    const key = 'f' + Date.now() + Math.random().toString(36).slice(2, 6);
    await addTake(key, f.name, f);
  }
  e.target.value = '';
});

async function addTake(key, label, blob) {
  let buffer;
  try {
    buffer = await getCtx().decodeAudioData(await blob.arrayBuffer());
  } catch {
    return toast(`${label}: 소리 파일을 읽지 못했어요`, true);
  }
  buffer = VT.trimSilence(buffer, getCtx());
  if (buffer.duration < 1) return toast(`${label}: 너무 짧아요. 다시 녹음해 주세요`, true);
  const analysis = VT.analyzeBuffer(buffer);
  const wav = VT.encodeWav(buffer);
  const old = S.takes.find((t) => t.key === key);
  if (old) URL.revokeObjectURL(old.url);
  const take = { key, label, wav, analysis, duration: buffer.duration, url: URL.createObjectURL(wav), transcript: '', transcribing: !!S.health?.groq };
  S.takes = S.takes.filter((t) => t.key !== key).concat(take).sort((a, b) => a.key.localeCompare(b.key));
  renderScripts();
  renderAnalysis();

  if (S.health?.groq) {
    try {
      const fd = new FormData();
      fd.append('audio', wav, 'take.wav');
      fd.append('language', 'auto');
      const j = await (await api('/v1/transcribe', { method: 'POST', form: fd })).json();
      take.transcript = j.text;
    } catch (err) {
      console.warn(err);
    }
    take.transcribing = false;
    renderScripts();
    renderAnalysis();
  }
}

function renderAnalysis() {
  const box = $('#analysis');
  if (!S.takes.length) {
    box.innerHTML = `<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M12 21c-4-3-7-6-7-11a7 7 0 0 1 14 0c0 5-3 8-7 11z"/><path d="M12 21V10M12 14l-3-2M12 12l3-2"/></svg><div>녹음하면 여기에 목소리 특징이 나타나요</div></div>`;
    return;
  }
  const sum = VT.summarize(S.takes.map((t) => t.analysis), S.takes.map((t) => t.transcript));
  S.summary = sum;
  const tips = [];
  if (sum.snrDb != null && sum.snrDb < 25) tips.push('배경 잡음이 좀 있어요. 조용한 곳에서 다시 녹음하면 더 비슷해져요.');
  if (sum.clipPercent > 0.1) tips.push('소리가 너무 커서 찢어진 부분이 있어요. 마이크에서 조금 떨어져 주세요.');
  if (sum.loudnessDb < -32) tips.push('소리가 작아요. 마이크에 조금 더 가까이 말해 주세요.');
  const q = tips.length
    ? `<div class="quality warn">${tips.map(esc).join('<br>')}</div>`
    : `<div class="quality">녹음 품질이 좋아요. 복제하기 좋은 상태예요 🌱</div>`;

  box.innerHTML = `
    <div class="stats">
      <div class="stat"><div class="k">평균 음높이</div><div class="v">${sum.pitchMedianHz ?? '-'}<small>Hz</small></div><div class="d"><span class="tag">${esc(sum.register)}</span></div></div>
      <div class="stat"><div class="k">음높이 범위</div><div class="v">${sum.pitchRangeSemitones ?? '-'}<small>반음</small></div><div class="d muted">${sum.pitchLowHz ?? '-'}~${sum.pitchHighHz ?? '-'} Hz</div></div>
      <div class="stat"><div class="k">억양</div><div class="v" style="font-size:16px">${esc(sum.intonation)}</div><div class="d muted">변화폭 ${sum.intonationSd ?? '-'} 반음</div></div>
      <div class="stat"><div class="k">말 속도</div><div class="v">${sum.syllablesPerSec ?? '-'}<small>음절/초</small></div><div class="d muted">${esc(sum.pace === '-' ? (S.health?.groq ? '받아쓰기 후 계산' : 'Groq 키 필요') : sum.pace)}</div></div>
      <div class="stat wide"><div class="k">음높이 흐름 (마지막 녹음)</div><canvas class="contour" id="contour"></canvas></div>
    </div>
    ${q}
    <p class="muted small" style="margin:10px 0 0">녹음 ${sum.duration}초 중 실제 말한 시간 ${sum.speechSeconds}초 · 잡음 대비 목소리 ${sum.snrDb ?? '-'}dB</p>`;
  drawContour($('#contour'), S.takes[S.takes.length - 1].analysis, sum.pitchMedianHz);
}

function drawContour(cv, an, median) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const lo = Math.log(60), hi = Math.log(420);
  const yOf = (f) => h - 10 - ((Math.log(f) - lo) / (hi - lo)) * (h - 20);
  const dur = an.frames.length ? an.frames[an.frames.length - 1].t || 1 : 1;
  g.font = '11px Pretendard, sans-serif';
  g.fillStyle = '#8C8778';
  [100, 200, 300].forEach((f) => {
    g.strokeStyle = '#E3E6DA'; g.beginPath(); g.moveTo(30, yOf(f)); g.lineTo(w - 6, yOf(f)); g.stroke();
    g.fillText(f + '', 4, yOf(f) + 4);
  });
  if (median) {
    g.setLineDash([4, 4]); g.strokeStyle = '#A3AD7A'; g.beginPath(); g.moveTo(30, yOf(median)); g.lineTo(w - 6, yOf(median)); g.stroke(); g.setLineDash([]);
  }
  g.fillStyle = '#2F4A3B';
  for (const f of an.frames) {
    if (!f.f0) continue;
    g.beginPath(); g.arc(30 + (f.t / dur) * (w - 40), yOf(f.f0), 1.6, 0, Math.PI * 2); g.fill();
  }
}

$('#cloneBtn').addEventListener('click', async () => {
  const btn = $('#cloneBtn');
  const fd = new FormData();
  fd.append('name', $('#voiceName').value.trim());
  fd.append('consent', $('#consent').checked ? 'true' : 'false');
  fd.append('persona', $('#persona').value.trim());
  fd.append('analysis', JSON.stringify(S.summary || null));
  fd.append('texts', JSON.stringify(S.takes.map((t) => t.transcript || '')));
  S.takes.forEach((t, i) => fd.append('audio', t.wav, `take${i + 1}.wav`));
  busy(btn, true);
  try {
    const v = await (await api('/v1/voices', { method: 'POST', form: fd })).json();
    toast(`“${v.name}” 목소리를 만들었어요!`);
    S.takes.forEach((t) => URL.revokeObjectURL(t.url));
    S.takes = [];
    $('#persona').value = '';
    renderScripts();
    renderAnalysis();
    await loadVoices(v.id);
  } catch (err) {
    toast(err.message, true);
  } finally {
    busy(btn, false);
    updateCloneBtn();
  }
});

// ----- 목소리 목록 -----
const STATE = { trained: '준비됨', training: '학습 중', created: '준비 중', failed: '실패' };
async function loadVoices(selectId) {
  try {
    S.voices = (await (await api('/v1/voices')).json()).voices;
  } catch (err) {
    return toast(err.message, true);
  }
  const list = $('#voiceList');
  list.innerHTML = S.voices.length
    ? S.voices.map((v) => `<div class="voice-row">
        <div class="voice-avatar">${esc(v.name.slice(0, 1))}</div>
        <div class="info"><div class="name">${esc(v.name)} <span class="tag ${v.state === 'failed' ? 'warn' : ''}">${STATE[v.state] || esc(v.state)}</span></div>
          <div class="sub">${v.analysis ? `${esc(v.analysis.register)} · ${v.analysis.pitchMedianHz ?? '-'}Hz · ${esc(v.analysis.intonation)}` : ''}${v.persona ? ' · 말투: ' + esc(v.persona) : ''}</div></div>
        <button class="btn sm ghost" data-persona="${v.id}">말투</button>
        <button class="btn sm ghost danger" data-remove="${v.id}">삭제</button>
      </div>`).join('')
    : `<div class="empty">아직 등록된 목소리가 없어요</div>`;

  const opts = S.voices.length
    ? S.voices.map((v) => `<option value="${v.id}">${esc(v.name)}${v.state && v.state !== 'trained' ? ' (' + (STATE[v.state] || v.state) + ')' : ''}</option>`).join('')
    : '<option value="">먼저 목소리를 등록하세요</option>';
  document.querySelectorAll('.voice-select').forEach((s) => {
    const prev = selectId || s.value;
    s.innerHTML = opts;
    if (prev && S.voices.some((v) => v.id === prev)) s.value = prev;
  });
  renderDocs();

  // 학습 중인 목소리는 상태를 주기적으로 확인
  const pending = S.voices.filter((v) => v.state && v.state !== 'trained' && v.state !== 'failed');
  clearTimeout(loadVoices._t);
  if (pending.length) {
    loadVoices._t = setTimeout(async () => {
      await Promise.all(pending.map((v) => api('/v1/voices/' + v.id).catch(() => null)));
      loadVoices();
    }, 5000);
  }
}

$('#voiceList').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.remove) {
    const v = S.voices.find((x) => x.id === b.dataset.remove);
    if (!confirm(`“${v?.name}” 목소리를 지울까요? Fish Audio에 있는 복제 모델도 같이 지워지고 되돌릴 수 없어요.`)) return;
    try { await api('/v1/voices/' + b.dataset.remove, { method: 'DELETE' }); toast('지웠어요'); loadVoices(); }
    catch (err) { toast(err.message, true); }
  }
  if (b.dataset.persona) {
    const v = S.voices.find((x) => x.id === b.dataset.persona);
    const p = prompt('대화할 때 쓸 말투·성격 (비우면 기본)', v?.persona || '');
    if (p === null) return;
    try { await api('/v1/voices/' + v.id, { method: 'PATCH', json: { persona: p } }); toast('말투를 바꿨어요'); loadVoices(); }
    catch (err) { toast(err.message, true); }
  }
});

// ================= 2. 말하기 =================
const PRESETS = [
  '안녕하세요! 저는 VoiceTwin으로 만든 제 목소리예요.',
  '오늘 날씨 진짜 좋다. 이따가 같이 산책 갈래?',
  'Hello! This is my cloned voice speaking in English.',
  '발표를 시작하겠습니다. 오늘 소개할 프로젝트는 목소리를 복제하는 앱입니다.',
];
$('#presets').innerHTML = PRESETS.map((p, i) => `<button class="preset" data-preset="${i}">${esc(p.length > 18 ? p.slice(0, 18) + '…' : p)}</button>`).join('');
$('#presets').addEventListener('click', (e) => {
  const b = e.target.closest('[data-preset]');
  if (b) { $('#ttsText').value = PRESETS[b.dataset.preset]; $('#ttsText').dispatchEvent(new Event('input')); }
});
$('#ttsText').addEventListener('input', () => ($('#ttsCount').textContent = `${$('#ttsText').value.length} / 3000`));
$('#ttsSpeed').addEventListener('input', () => ($('#ttsSpeedVal').textContent = Number($('#ttsSpeed').value).toFixed(2).replace(/0$/, '') + '×'));
$('#ttsText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#ttsBtn').click(); });

$('#ttsBtn').addEventListener('click', async () => {
  const voice_id = $('#ttsVoice').value;
  const text = $('#ttsText').value.trim();
  if (!voice_id) return toast('먼저 목소리를 등록해 주세요', true);
  if (!text) return toast('읽을 글을 써 주세요', true);
  const btn = $('#ttsBtn');
  busy(btn, true);
  try {
    const blob = await (await api('/v1/tts', { method: 'POST', json: { voice_id, text, speed: Number($('#ttsSpeed').value) } })).blob();
    const url = URL.createObjectURL(blob);
    const name = S.voices.find((v) => v.id === voice_id)?.name || '';
    const clips = $('#clips');
    if (clips.querySelector('.empty')) clips.innerHTML = '';
    const el = document.createElement('div');
    el.className = 'clip';
    el.innerHTML = `<p><b>${esc(name)}</b> · ${esc(text.length > 80 ? text.slice(0, 80) + '…' : text)}</p>
      <audio controls src="${url}"></audio>
      <div class="row" style="justify-content:flex-end;margin-top:6px"><a class="btn sm ghost" href="${url}" download="voicetwin-${Date.now()}.mp3">내려받기</a></div>`;
    clips.prepend(el);
    el.querySelector('audio').play().catch(() => {});
  } catch (err) {
    toast(err.message, true);
  } finally {
    busy(btn, false);
  }
});

// ================= 3. 실시간 대화 =================
const L = {
  active: false, ws: null, stream: null, ctx: null, analyser: null, loop: null,
  rec: null, mime: '', speaking: false, speechStart: 0, lastVoice: 0, segStart: 0,
  noise: 0.01, calibrateUntil: 0, playing: false, queue: [], audio: new Audio(),
  currentTurn: -1, aiBubble: null,
};

function liveStatus(t) { $('#liveStatus').textContent = t; }
function bubble(cls, text) {
  const d = document.createElement('div');
  d.className = 'bubble ' + cls;
  d.textContent = text;
  $('#chat').appendChild(d);
  $('#chat').scrollTop = $('#chat').scrollHeight;
  return d;
}

function connectWs(withMic) {
  return new Promise((resolve, reject) => {
    const voice_id = $('#liveVoice').value;
    if (!voice_id) return reject(new Error('먼저 목소리를 등록해 주세요'));
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/v1/realtime');
    ws.binaryType = 'arraybuffer';
    L.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'start', voice_id, password: S.pw, persona: $('#livePersona').value.trim() || undefined,
      mime: L.mime || pickMime() || 'audio/webm', language: $('#liveLang').value,
    }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'ready') resolve(ws);
      onLiveMessage(m);
    };
    ws.onerror = () => reject(new Error('서버에 연결하지 못했어요'));
    ws.onclose = () => {
      if (L.ws === ws) L.ws = null;
      if (L.active && withMic) { liveStatus('연결이 끊겼어요. 다시 눌러 주세요'); stopLive(); }
    };
  });
}

function onLiveMessage(m) {
  switch (m.type) {
    case 'ready': liveStatus(L.active ? '듣고 있어요… 말해 보세요' : '연결됐어요'); break;
    case 'transcribing': liveStatus('알아듣는 중…'); break;
    case 'transcript':
      if (m.empty) { liveStatus('잘 못 알아들었어요. 다시 말해 주세요'); break; }
      bubble('me', m.text);
      break;
    case 'thinking':
      L.currentTurn = m.turn;
      stopPlayback();
      L.aiBubble = bubble('ai', '…');
      L.aiBubble.dataset.empty = '1';
      liveStatus('생각 중…');
      break;
    case 'reply_delta':
      if (m.turn !== L.currentTurn || !L.aiBubble) break;
      if (L.aiBubble.dataset.empty) { L.aiBubble.textContent = ''; delete L.aiBubble.dataset.empty; }
      L.aiBubble.textContent += m.text;
      $('#chat').scrollTop = $('#chat').scrollHeight;
      break;
    case 'audio':
      if (m.turn !== L.currentTurn) break;
      enqueueAudio(m.data, m.mime);
      break;
    case 'done':
      if (m.turn === L.currentTurn && L.aiBubble?.dataset.empty) L.aiBubble.remove();
      if (!L.playing && !L.queue.length) liveStatus(L.active ? '듣고 있어요…' : '대기 중');
      break;
    case 'reset': $('#chat').innerHTML = ''; bubble('sys', '대화 기록을 지웠어요'); break;
    case 'error': bubble('err', m.message); liveStatus(L.active ? '듣고 있어요…' : '대기 중'); break;
  }
}

function enqueueAudio(b64, mime) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  L.queue.push(URL.createObjectURL(new Blob([arr], { type: mime || 'audio/mpeg' })));
  playNext();
}
function playNext() {
  if (L.playing || !L.queue.length) return;
  const url = L.queue.shift();
  L.playing = true;
  liveStatus('말하는 중… (끼어들어도 돼요)');
  L.audio.src = url;
  L.audio.onended = L.audio.onerror = () => {
    URL.revokeObjectURL(url);
    L.playing = false;
    if (L.queue.length) playNext();
    else liveStatus(L.active ? '듣고 있어요…' : '대기 중');
  };
  L.audio.play().catch(() => { L.playing = false; });
}
function stopPlayback() {
  L.audio.pause();
  L.queue.forEach((u) => URL.revokeObjectURL(u));
  L.queue = [];
  L.playing = false;
}

function startSegment() {
  const chunks = [];
  const rec = new MediaRecorder(L.stream, L.mime ? { mimeType: L.mime } : undefined);
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => {
    if (rec._send && L.ws?.readyState === 1) {
      new Blob(chunks, { type: rec.mimeType || L.mime }).arrayBuffer().then((buf) => L.ws?.send(buf));
    }
  };
  rec.start();
  L.rec = rec;
  L.segStart = performance.now();
}
function finishSegment(send) {
  if (!L.rec) return;
  L.rec._send = send;
  if (L.rec.state === 'recording') L.rec.stop();
  if (L.active) startSegment();
}

function vadTick() {
  const buf = new Float32Array(L.analyser.fftSize);
  L.analyser.getFloatTimeDomainData(buf);
  let s = 0;
  for (const x of buf) s += x * x;
  const rms = Math.sqrt(s / buf.length);
  const now = performance.now();
  $('#micRing').style.transform = `scale(${1 + Math.min(0.35, rms * 6)})`;

  if (now < L.calibrateUntil) { L.noise = Math.max(L.noise * 0.8 + rms * 0.2, 0.002); return; }
  const thr = Math.max(0.012, L.noise * 2.8) * (L.playing ? 2.2 : 1);

  if (rms > thr) {
    if (!L.speaking) { L.speaking = true; L.speechStart = now; }
    L.lastVoice = now;
    // AI가 말하는 중에 사람이 말하면 끊기
    if (L.playing && now - L.speechStart > 280) {
      stopPlayback();
      L.currentTurn = -1;
      L.ws?.readyState === 1 && L.ws.send(JSON.stringify({ type: 'interrupt' }));
      liveStatus('듣고 있어요…');
    }
  } else {
    if (!L.speaking) L.noise = L.noise * 0.97 + rms * 0.03;
    if (L.speaking && now - L.lastVoice > 750) {
      L.speaking = false;
      const dur = L.lastVoice - L.speechStart;
      if (dur > 300) finishSegment(true);
    } else if (!L.speaking && now - L.segStart > 8000) {
      finishSegment(false); // 조용한 녹음은 버리고 새로 시작
    }
  }
  if (L.speaking && now - L.speechStart > 20000) { L.speaking = false; finishSegment(true); }
}

async function startLive() {
  if (!$('#liveVoice').value) return toast('먼저 목소리를 등록해 주세요', true);
  if (!window.MediaRecorder) return toast('이 브라우저는 녹음을 지원하지 않아요', true);
  try {
    L.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    return toast('마이크를 쓸 수 없어요. 마이크 권한을 허용해 주세요', true);
  }
  // 모바일 자동재생 제한 풀기 (버튼 누른 순간에 한 번 재생)
  L.audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
  L.audio.play().catch(() => {});

  L.mime = pickMime();
  L.active = true;
  $('#micBtn').classList.add('live');
  liveStatus('연결 중…');
  try {
    if (L.ws?.readyState === 1) L.ws.close();
    await connectWs(true);
  } catch (err) {
    toast(err.message, true);
    return stopLive();
  }
  L.ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = L.ctx.createMediaStreamSource(L.stream);
  L.analyser = L.ctx.createAnalyser();
  L.analyser.fftSize = 1024;
  src.connect(L.analyser);
  L.calibrateUntil = performance.now() + 600;
  L.noise = 0.005;
  startSegment();
  L.loop = setInterval(vadTick, 40);
  liveStatus('듣고 있어요… 말해 보세요');
}

function stopLive() {
  L.active = false;
  clearInterval(L.loop);
  if (L.rec?.state === 'recording') { L.rec._send = false; L.rec.stop(); }
  L.rec = null;
  L.stream?.getTracks().forEach((t) => t.stop());
  L.ctx?.close().catch(() => {});
  L.ctx = null;
  L.speaking = false;
  stopPlayback();
  L.ws?.close();
  $('#micBtn').classList.remove('live');
  $('#micRing').style.transform = '';
  liveStatus('버튼을 눌러 대화를 시작하세요');
}

$('#micBtn').addEventListener('click', () => (L.active ? stopLive() : startLive()));

async function sendLiveText() {
  const text = $('#liveText').value.trim();
  if (!text) return;
  try {
    if (!L.ws || L.ws.readyState !== 1) await connectWs(false);
    $('#liveText').value = '';
    // 글로 보낼 때도 자동재생이 되도록 (버튼/엔터를 누른 순간)
    if (!L.playing) L.audio.play().catch(() => {});
    L.ws.send(JSON.stringify({ type: 'text', text }));
  } catch (err) {
    toast(err.message, true);
  }
}
$('#liveSend').addEventListener('click', sendLiveText);
$('#liveText').addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && sendLiveText());
$('#liveReset').addEventListener('click', () => {
  if (L.ws?.readyState === 1) L.ws.send(JSON.stringify({ type: 'reset' }));
  else { $('#chat').innerHTML = ''; }
});
$('#liveVoice').addEventListener('change', () => {
  const v = S.voices.find((x) => x.id === $('#liveVoice').value);
  $('#livePersona').placeholder = v?.persona ? '저장된 말투: ' + v.persona : '비워 두면 기본 말투로 대화해요';
  if (L.ws) { L.active ? stopLive() : L.ws.close(); }
});

// ================= 4. API =================
async function loadKeys() {
  try {
    const { keys } = await (await api('/api/keys')).json();
    $('#keyList').innerHTML = keys.length
      ? keys.map((k) => `<div class="key-row"><div><b>${esc(k.name)}</b><div class="muted small"><code>${esc(k.prefix)}…</code> · ${new Date(k.createdAt).toLocaleDateString('ko-KR')} 생성 · ${k.uses || 0}회 사용</div></div>
          <button class="btn sm ghost danger" data-key-del="${k.id}">삭제</button></div>`).join('')
      : '<div class="empty">아직 만든 키가 없어요</div>';
  } catch (err) {
    toast(err.message, true);
  }
}
$('#keyCreate').addEventListener('click', async () => {
  try {
    const k = await (await api('/api/keys', { method: 'POST', json: { name: $('#keyName').value.trim() } })).json();
    $('#keyName').value = '';
    $('#newKey').className = 'keybox';
    $('#newKey').innerHTML = `<div style="width:100%" class="small"><b>새 키예요. 지금 한 번만 보여요!</b> 복사해서 안전한 곳에 넣어 두세요.</div>
      <code>${esc(k.key)}</code><button class="btn sm" id="copyKey">복사</button>`;
    $('#copyKey').onclick = () => copy(k.key);
    loadKeys();
  } catch (err) {
    toast(err.message, true);
  }
});
$('#keyList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-key-del]');
  if (!b || !confirm('이 키를 지울까요? 이 키를 쓰는 앱은 더 이상 접속할 수 없어요.')) return;
  await api('/api/keys/' + b.dataset.keyDel, { method: 'DELETE' }).catch((err) => toast(err.message, true));
  loadKeys();
});

function renderDocs() {
  const base = location.origin;
  const vid = S.voices[0]?.id || 'voice_xxxxxxxx';
  const code = (s) => `<pre><button class="copy">복사</button><code>${esc(s.trim())}</code></pre>`;
  const ep = (m, path, desc, body) => `<div class="endpoint"><h4><span class="method ${m === 'WS' ? 'ws' : ''}">${m}</span><code>${path}</code></h4><p>${desc}</p>${body}</div>`;
  $('#apiDocs').innerHTML = [
    `<p class="small" style="margin:0 0 6px">모든 요청에 <span class="inline-code">Authorization: Bearer vt_...</span> 헤더를 넣어요. 주소: <span class="inline-code">${esc(base)}</span></p>`,
    ep('GET', '/v1/voices', '등록된 목소리 목록 (id, 이름, 분석 결과)', code(`curl ${base}/v1/voices \\\n  -H "Authorization: Bearer $VOICETWIN_KEY"`)),
    ep('POST', '/v1/tts', '텍스트 → 복제 목소리 mp3. <span class="inline-code">speed</span> 0.5~2, <span class="inline-code">format</span> mp3·wav·opus', code(`
curl ${base}/v1/tts \\
  -H "Authorization: Bearer $VOICETWIN_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"voice_id":"${vid}","text":"안녕하세요!","speed":1}' \\
  --output hello.mp3`) + code(`
// Node.js / 다른 앱 서버에서
const r = await fetch("${base}/v1/tts", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + process.env.VOICETWIN_KEY,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ voice_id: "${vid}", text: "안녕하세요!" }),
});
const mp3 = Buffer.from(await r.arrayBuffer());`)),
    ep('POST', '/v1/chat', '한 번 주고받는 대화. 글(text) 또는 녹음 파일(audio)을 보내면 답 글 + 복제 목소리 mp3(base64)를 줘요.', code(`
const r = await fetch("${base}/v1/chat", {
  method: "POST",
  headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
  body: JSON.stringify({
    voice_id: "${vid}",
    text: "오늘 기분 어때?",
    history: [], // [{role:"user",content:"..."},{role:"assistant",content:"..."}]
  }),
});
const { user_text, reply_text, audio_base64 } = await r.json();`)),
    ep('POST', '/v1/transcribe', '녹음 → 글 (multipart, 필드 <span class="inline-code">audio</span>, 선택 <span class="inline-code">language</span>=ko·en·auto)', code(`
curl ${base}/v1/transcribe \\
  -H "Authorization: Bearer $VOICETWIN_KEY" \\
  -F audio=@voice.m4a -F language=ko`)),
    ep('WS', '/v1/realtime', '실시간 대화. 말 한마디가 끝날 때마다 녹음을 바이너리로 보내면, 받아쓴 글 → 답 글(조각) → 문장별 목소리(mp3, base64) 순서로 와요.', code(`
const ws = new WebSocket("${base.replace(/^http/, 'ws')}/v1/realtime");
ws.onopen = () => ws.send(JSON.stringify({
  type: "start", key: KEY, voice_id: "${vid}",
  mime: "audio/webm", language: "ko",
  persona: "친절한 영어 선생님", // 선택
}));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  // m.type: ready | transcript | thinking | reply_delta | audio | done | error
  if (m.type === "audio") playMp3Base64(m.data); // m.seq 순서대로 옴
};
// 말 한마디 녹음이 끝나면:   ws.send(audioBlob)
// 글로 보내기:              ws.send(JSON.stringify({ type: "text", text: "안녕" }))
// AI 말 끊기:               ws.send(JSON.stringify({ type: "interrupt" }))
// 대화 기록 지우기:          ws.send(JSON.stringify({ type: "reset" }))`)),
  ].join('');
  $('#apiDocs').querySelectorAll('pre .copy').forEach((b) => (b.onclick = () => copy(b.nextElementSibling.textContent)));
}

renderScripts();
renderAnalysis();
init().catch((e) => toast('서버에 연결하지 못했어요: ' + e.message, true));
