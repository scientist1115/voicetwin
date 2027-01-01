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
  if (!h.groq) warn.push('GROQ_API_KEY 가 없어서 받아쓰기와 말 속도 분석이 안 돼요.');
  if (/-free$/.test(h.ttsModel || '')) { $('#ttsSpeed').disabled = true; $('#ttsSpeed').value = 1; $('#ttsSpeedVal').textContent = '1× (무료 모델은 속도 조절 안 돼요)'; }
  if (warn.length) { $('#banner').innerHTML = warn.map(esc).join('<br>'); $('#banner').classList.remove('hidden'); }

  if (h.passwordRequired) {
    const ok = S.pw && (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: S.pw }) })).ok;
    if (!ok) return showLogin();
  }
  loadVoices();
}

// ================= 1. 목소리 등록 =================
// 처음 8문장(기본)만 읽어도 되고, 뒤의 추가 문장을 더 읽을수록 더 비슷해져요.
// t = 어떤 말투인지 작은 표시, 각 문장은 소리(모음·받침), 높낮이, 속도가 골고루 섞이게 골랐어요.
const SCRIPTS = [
  { t: '동의', s: (n) => `저는 ${n || '○○○'}입니다. 이 녹음은 제 목소리이고, 인공지능으로 제 목소리를 복제하는 것에 동의합니다.` },
  { t: '차분하게', s: () => '오늘 아침에는 하늘이 맑아서, 창문을 활짝 열고 따뜻한 차를 한 잔 마셨어요.' },
  { t: '질문', s: () => '혹시 내일 시간 괜찮으면, 학교 끝나고 같이 도서관 가서 과제 할래?' },
  { t: '신나게', s: () => '와, 진짜 대박이다! 이걸 우리가 직접 만들었다니 믿기지가 않아.' },
  { t: '숫자·영어', s: () => '숫자는 하나, 둘, 셋, 넷, 다섯. 영어로는 one, two, three, four, five라고 말해요.' },
  { t: '미안한 마음', s: () => '그때는 정말 미안했어. 내가 너무 서둘렀던 것 같아. 다음엔 더 조심할게.' },
  { t: '발표', s: () => '여러분, 안녕하세요! 오늘 발표할 주제는 바로 인공지능 목소리 복제 기술입니다.' },
  { t: '망설임', s: () => '음, 글쎄… 잘 모르겠는데? 한번 생각해 보고 내일 다시 얘기해 줄게.' },
  // ---- 여기부터 추가 문장 (선택) ----
  { t: '친구에게', s: () => '야, 너 어제 그 영상 봤어? 나 진짜 배꼽 빠지는 줄 알았잖아, 다시 봐도 웃겨.' },
  { t: '설명하듯', s: () => '먼저 물을 끓이고, 면을 넣은 다음에, 삼 분 정도 기다렸다가 불을 끄면 돼요.' },
  { t: '긴 문장', s: () => '어릴 때 할머니 댁 마당에서 여름 내내 수박을 먹으며 별을 세던 기억이 아직도 또렷하게 남아 있어요.' },
  { t: '놀람', s: () => '어, 잠깐만! 이게 왜 여기 있지? 분명히 아까는 없었는데, 누가 갖다 놓은 거야?' },
  { t: '부드럽게', s: () => '괜찮아, 천천히 해도 돼. 급할 것 없으니까 편하게 숨 한 번 쉬고 다시 시작해 보자.' },
  { t: '안내 방송', s: () => '안내 말씀드립니다. 잠시 후 세 시부터 강당에서 행사가 시작되오니 자리에 앉아 주시기 바랍니다.' },
  { t: '숫자·날짜', s: () => '오늘은 이천이십칠 년 일월 일일이고, 전화번호는 공일공에 일이삼사, 오육칠팔이에요.' },
  { t: '영어 문장', s: () => 'Nice to meet you. My favorite subject is science, and I love building things with my friends.' },
  { t: '단호하게', s: () => '아니, 그건 안 돼. 약속은 약속이니까 끝까지 지켜야 해. 이번만큼은 양보 못 해.' },
  { t: '속삭이듯', s: () => '쉿, 조용히 해. 동생이 이제 막 잠들었거든. 우리 저쪽 방에 가서 이야기하자.' },
  { t: '감사', s: () => '도와주셔서 정말 감사합니다. 덕분에 큰 힘이 됐고, 잊지 않고 꼭 보답하겠습니다.' },
  { t: '받침 많은 말', s: () => '깊은 숲속 옹달샘에서 맑은 물을 떠 마시고, 앞산 뒷산 꽃밭을 끝없이 걸었어요.' },
];
const BASIC_COUNT = 8;

const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function renderScripts() {
  const name = $('#voiceName').value.trim();
  $('#scripts').innerHTML = SCRIPTS.map((item, i) => {
    const fn = item.s;
    const key = 's' + i;
    const take = S.takes.find((t) => t.key === key);
    const rec = S.recording?.key === key;
    const meta = rec
      ? `<div class="meta" id="recMeta">녹음 중… 0초 (다 읽으면 다시 누르세요)</div>`
      : take
        ? `<div class="meta">${take.duration.toFixed(1)}초 녹음됨${take.transcript ? ' · 들린 말: “' + esc(take.transcript) + '”' : take.transcribing ? ' · 받아쓰는 중…' : ''}</div>`
        : '';
    const head = i === BASIC_COUNT
      ? `<div class="script-group"><b>추가 문장 ${SCRIPTS.length - BASIC_COUNT}개 (선택)</b><span>더 읽을수록 더 비슷해지고 분석도 정확해져요. 지치면 몇 개만 골라 읽어도 돼요.</span></div>`
      : i === 0 ? `<div class="script-group"><b>기본 ${BASIC_COUNT}문장</b><span>이것만 읽어도 복제할 수 있어요 (약 1분).</span></div>` : '';
    return head + `<div class="script ${take ? 'done' : ''} ${rec ? 'recording' : ''}">
      <span class="idx">${i + 1}</span>
      <div><div class="say"><span class="tag">${esc(item.t)}</span>${esc(fn(name))}</div>${meta}</div>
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
  $('#meterFill').style.width = Math.min(100, (total / 60) * 100) + '%';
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
    : total < 60 ? '지금도 되지만, 1분 이상 녹음하면 더 비슷해져요' : '준비됐어요!';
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

function stat(k, v, unit, d, tag) {
  return `<div class="stat"><div class="k">${k}</div><div class="v">${v ?? '-'}${unit && v != null ? `<small>${unit}</small>` : ''}</div>${tag ? `<div class="d"><span class="tag">${esc(tag)}</span></div>` : ''}${d ? `<div class="d muted">${d}</div>` : ''}</div>`;
}
function statText(k, text, d) {
  return `<div class="stat"><div class="k">${k}</div><div class="v txt">${esc(text)}</div>${d ? `<div class="d muted">${d}</div>` : ''}</div>`;
}

function renderAnalysis() {
  const box = $('#analysis');
  if (!S.takes.length) {
    S.summary = null;
    box.innerHTML = `<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M12 21c-4-3-7-6-7-11a7 7 0 0 1 14 0c0 5-3 8-7 11z"/><path d="M12 21V10M12 14l-3-2M12 12l3-2"/></svg><div>녹음하면 여기에 목소리 특징이 나타나요</div><div class="small">음높이 · 음색 · 맑기 · 말 속도 · 쉼 · 억양 · 녹음 품질</div></div>`;
    return;
  }
  const sum = VT.summarize(S.takes.map((t) => t.analysis), S.takes.map((t) => t.transcript), S.takes.map((t) => t.label));
  S.summary = sum;
  if (!S.takes.some((t) => t.key === S.contourKey)) S.contourKey = S.takes[S.takes.length - 1].key;
  const p = sum.readinessParts;
  const level = sum.readiness >= 80 ? '아주 좋아요' : sum.readiness >= 60 ? '괜찮아요' : '조금 더 녹음해 주세요';
  const rateNote = sum.pace !== '-' ? sum.pace : !S.health?.groq ? 'Groq 키가 있어야 계산돼요' : S.takes.some((t) => t.transcribing) ? '받아쓰는 중…' : '받아쓴 글이 없어요';
  const snrLabel = sum.snrDb == null ? '-' : sum.snrDb >= 35 ? '아주 깨끗해요' : sum.snrDb >= 25 ? '깨끗해요' : '잡음이 있어요';
  const e = sum.endings;

  box.innerHTML = `
    <div class="profile">
      <div class="profile-text">${esc(sum.profile)}</div>
      <div class="row between small" style="margin-top:12px"><b>복제 준비도</b><span><b class="ready-num">${sum.readiness}</b> / 100 · ${level}</span></div>
      <div class="meter-bar"><div class="meter-fill" style="width:${sum.readiness}%"></div></div>
      <div class="muted small" style="margin-top:6px">말한 길이 ${p.length}/40 · 녹음 품질 ${p.quality}/25 · 찢어짐 없음 ${p.clipping}/15 · 다양한 말투 ${p.variety}/20</div>
      ${sum.tips.length ? `<ul class="tips">${sum.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
    </div>

    <h4 class="sec">음높이</h4>
    <div class="stats">
      ${stat('평균 음높이', sum.pitchMedianHz, 'Hz', null, sum.register)}
      ${stat('음높이 범위', sum.pitchRangeSemitones, '반음', `${sum.pitchLowHz ?? '-'} ~ ${sum.pitchHighHz ?? '-'} Hz (아래 10%~위 10%)`)}
      ${statText('억양', sum.intonation, `평균에서 벗어나는 정도 ${sum.intonationSd ?? '-'} 반음`)}
      ${statText('음높이 안정도', sum.stability, `0.016초마다 음높이가 바뀌는 정도 ${sum.jitterPct ?? '-'}%`)}
    </div>
    <div class="chart-head"><span class="k">음높이 흐름</span><div class="chips-sel">${S.takes.map((t) => `<button class="${t.key === S.contourKey ? 'on' : ''}" data-contour="${t.key}">${esc(t.label.replace('문장 ', ''))}</button>`).join('')}</div></div>
    <canvas class="chart" id="contour"></canvas>
    <div class="chart-head"><span class="k">음높이 분포 · 가장 많이 쓰는 높이</span></div>
    <canvas class="chart short" id="hist"></canvas>

    <h4 class="sec">음색</h4>
    <div class="stats">
      ${stat('음색 밝기', sum.centroidHz, 'Hz', '소리 에너지의 무게중심. 높을수록 밝은 소리', sum.timbre)}
      ${stat('맑기 (배음 대 잡음)', sum.hnrDb, 'dB', '높을수록 맑고, 낮을수록 허스키·숨소리', sum.clarity)}
      ${stat('고음 에너지', sum.tiltDb, 'dB', '1~5kHz 에너지 ÷ 1kHz 아래 에너지. 클수록 또렷함')}
      ${stat('울림 비율', sum.voicedRatio, '%', '말한 시간 중 성대가 울린(모음·유성음) 비율')}
    </div>
    <div class="chart-head"><span class="k">주파수 분포 · 평균 스펙트럼</span></div>
    <canvas class="chart" id="spectrum"></canvas>

    <h4 class="sec">말하는 습관</h4>
    <div class="stats">
      ${stat('말 속도', sum.syllablesPerSec, '음절/초', rateNote)}
      ${stat('쉼', sum.pausesPerMin, '회/분', `${esc(sum.pauseStyle)} · 0.2초 넘는 쉼 ${sum.pauseCount}번, 평균 ${sum.pauseAvg ?? '-'}초`)}
      ${stat('강약', sum.loudnessSd, 'dB', '말하는 동안 소리 크기가 바뀌는 정도', sum.dynamics)}
      ${statText('문장 끝 억양', `↗ ${e.up} · ↘ ${e.down} · → ${e.flat}`, '올라감 · 내려감 · 평평. 질문은 올라가고 평서문은 내려가는 게 자연스러워요')}
    </div>

    <h4 class="sec">녹음 품질</h4>
    <div class="stats">
      ${stat('잡음 대비 목소리', sum.snrDb, 'dB', '25dB 이상이면 복제에 충분', snrLabel)}
      ${stat('찢어진 소리', sum.clipPercent, '%', sum.clipPercent < 0.05 ? '없어요' : '마이크에서 조금 떨어져 주세요')}
      ${stat('전체 녹음', sum.duration, '초', `실제로 말한 시간 ${sum.speechSeconds}초`)}
      ${stat('가장 큰 소리', sum.loudnessDb, 'dBFS', '-20 ~ -6 사이가 알맞아요')}
    </div>

    <h4 class="sec">녹음별 분석</h4>
    <div class="table-wrap"><table class="takes">
      <thead><tr><th>녹음</th><th>길이</th><th>음높이</th><th>속도</th><th>끝 억양</th></tr></thead>
      <tbody>${sum.perTake.map((t) => `<tr><td title="${esc(t.transcript)}">${esc(t.label)}</td><td>${t.duration}초</td><td>${t.pitchHz ?? '-'} Hz</td><td>${t.rate ?? '-'}</td><td>${esc(t.endingKo)}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="muted small" style="margin:12px 0 0">분석은 브라우저에서 계산한 추정치예요. 마이크와 방 환경에 따라 조금씩 달라질 수 있어요.</p>`;

  drawContour($('#contour'), S.takes.find((t) => t.key === S.contourKey).analysis, sum.pitchMedianHz);
  drawHist($('#hist'), sum);
  drawSpectrum($('#spectrum'), sum.charts.bands);
}

$('#analysis').addEventListener('click', (e) => {
  const b = e.target.closest('[data-contour]');
  if (!b) return;
  S.contourKey = b.dataset.contour;
  document.querySelectorAll('[data-contour]').forEach((x) => x.classList.toggle('on', x === b));
  drawContour($('#contour'), S.takes.find((t) => t.key === S.contourKey).analysis, S.summary?.pitchMedianHz);
});

function setupCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.font = '11px Pretendard, sans-serif';
  return { g, w, h };
}
const C = { grid: '#E3E6DA', label: '#8C8778', main: '#2F4A3B', sage: '#8FA585', olive: '#A3AD7A', mint: '#C9E4D6' };

function drawContour(cv, an, median) {
  const { g, w, h } = setupCanvas(cv);
  const L0 = 34, B = 18;
  const lo = Math.log(60), hi = Math.log(420);
  const yOf = (f) => h - B - ((Math.log(f) - lo) / (hi - lo)) * (h - B - 8);
  const dur = an.frames.length ? an.frames[an.frames.length - 1].t || 1 : 1;
  const xOf = (t) => L0 + (t / dur) * (w - L0 - 8);
  g.fillStyle = C.label;
  [100, 200, 300].forEach((f) => {
    g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L0, yOf(f)); g.lineTo(w - 8, yOf(f)); g.stroke();
    g.fillText(f + 'Hz', 0, yOf(f) + 4);
  });
  const step = dur > 12 ? 5 : dur > 5 ? 2 : 1;
  for (let t = 0; t <= dur; t += step) g.fillText(t + '초', xOf(t) - 6, h - 4);
  if (median) {
    g.setLineDash([4, 4]); g.strokeStyle = C.olive; g.beginPath(); g.moveTo(L0, yOf(median)); g.lineTo(w - 8, yOf(median)); g.stroke(); g.setLineDash([]);
  }
  g.fillStyle = C.main;
  for (const f of an.frames) {
    if (!f.f0) continue;
    g.beginPath(); g.arc(xOf(f.t), yOf(f.f0), 1.6, 0, Math.PI * 2); g.fill();
  }
}

function drawHist(cv, sum) {
  const { g, w, h } = setupCanvas(cv);
  const { hist, histEdges } = sum.charts;
  const L0 = 34, B = 18;
  const max = Math.max(1, ...hist);
  const lo = Math.log(histEdges[0]), hi = Math.log(histEdges[histEdges.length - 1]);
  const xOf = (f) => L0 + ((Math.log(f) - lo) / (hi - lo)) * (w - L0 - 8);
  const top = hist.indexOf(Math.max(...hist));
  hist.forEach((n, i) => {
    const x0 = xOf(histEdges[i]) + 1, x1 = xOf(histEdges[i + 1]) - 1;
    const bh = (n / max) * (h - B - 6);
    g.fillStyle = i === top ? C.main : C.sage;
    g.beginPath();
    g.roundRect ? g.roundRect(x0, h - B - bh, x1 - x0, bh, [3, 3, 0, 0]) : g.rect(x0, h - B - bh, x1 - x0, bh);
    g.fill();
  });
  g.fillStyle = C.label;
  [80, 100, 150, 200, 300].forEach((f) => g.fillText(f + '', xOf(f) - 8, h - 4));
  g.fillText('Hz', 4, h - 4);
}

function drawSpectrum(cv, bands) {
  const { g, w, h } = setupCanvas(cv);
  if (!bands.length) return;
  const L0 = 34, B = 18;
  const maxDb = Math.max(...bands.map((b) => b.db));
  const RANGE = 60;
  const lo = Math.log(80), hi = Math.log(8000);
  const xOf = (f) => L0 + ((Math.log(f) - lo) / (hi - lo)) * (w - L0 - 8);
  const yOf = (d) => 10 + (Math.min(RANGE, maxDb - d) / RANGE) * (h - B - 10);
  g.fillStyle = C.label;
  [0, -20, -40, -60].forEach((d) => {
    g.strokeStyle = C.grid; g.beginPath(); g.moveTo(L0, yOf(maxDb + d)); g.lineTo(w - 8, yOf(maxDb + d)); g.stroke();
    g.fillText(d + 'dB', 2, yOf(maxDb + d) + 4);
  });
  [[100, '100'], [250, '250'], [500, '500'], [1000, '1k'], [2000, '2k'], [4000, '4k'], [7000, '7k']].forEach(([f, t]) => g.fillText(t, xOf(f) - 8, h - 4));
  g.beginPath();
  g.moveTo(xOf(bands[0].hz), h - B);
  bands.forEach((b) => g.lineTo(xOf(b.hz), yOf(b.db)));
  g.lineTo(xOf(bands[bands.length - 1].hz), h - B);
  g.closePath();
  g.fillStyle = 'rgba(201, 228, 214, 0.7)';
  g.fill();
  g.beginPath();
  bands.forEach((b, i) => (i ? g.lineTo : g.moveTo).call(g, xOf(b.hz), yOf(b.db)));
  g.strokeStyle = C.main; g.lineWidth = 1.6; g.stroke();
}

$('#cloneBtn').addEventListener('click', async () => {
  const btn = $('#cloneBtn');
  const fd = new FormData();
  fd.append('name', $('#voiceName').value.trim());
  fd.append('consent', $('#consent').checked ? 'true' : 'false');
  const { charts, ...saved } = S.summary || {};
  fd.append('analysis', JSON.stringify(S.summary ? saved : null));
  fd.append('texts', JSON.stringify(S.takes.map((t) => t.transcript || '')));
  S.takes.forEach((t, i) => fd.append('audio', t.wav, `take${i + 1}.wav`));
  busy(btn, true);
  try {
    const v = await (await api('/v1/voices', { method: 'POST', form: fd })).json();
    toast(`“${v.name}” 목소리를 만들었어요!`);
    S.takes.forEach((t) => URL.revokeObjectURL(t.url));
    S.takes = [];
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
function voiceDetail(a) {
  const row = (k, v) => (v == null || v === '-' ? '' : `<div><span class="muted">${k}</span><b>${esc(v)}</b></div>`);
  const u = (v, unit) => (v == null ? null : v + unit);
  return `${a.profile ? `<p>${esc(a.profile)}</p>` : ''}<div class="detail-grid">
    ${row('평균 음높이', u(a.pitchMedianHz, 'Hz'))}${row('음높이 범위', u(a.pitchRangeSemitones, '반음'))}
    ${row('억양', a.intonation)}${row('음색', a.timbre)}${row('맑기', u(a.hnrDb, 'dB'))}
    ${row('말 속도', u(a.syllablesPerSec, '음절/초'))}${row('쉼', u(a.pausesPerMin, '회/분'))}
    ${row('녹음 길이', u(a.duration, '초'))}${row('복제 준비도', u(a.readiness, '/100'))}</div>`;
}
const STATE = { trained: '준비됨', training: '학습 중', created: '준비 중', failed: '실패' };
async function loadVoices(selectId) {
  try {
    S.voices = (await (await api('/v1/voices')).json()).voices;
  } catch (err) {
    return toast(err.message, true);
  }
  const list = $('#voiceList');
  list.innerHTML = S.voices.length
    ? S.voices.map((v) => `<div class="voice-item">
        <div class="voice-row">
          <div class="voice-avatar">${esc(v.name.slice(0, 1))}</div>
          <div class="info"><div class="name">${esc(v.name)} <span class="tag ${v.state === 'failed' ? 'warn' : ''}">${STATE[v.state] || esc(v.state)}</span></div>
            <div class="sub">${v.analysis ? `${esc(v.analysis.register)} · ${v.analysis.pitchMedianHz ?? '-'}Hz · ${esc(v.analysis.timbre || v.analysis.intonation)}` : ''}</div></div>
          ${v.analysis ? `<button class="btn sm ghost" data-detail="${v.id}">분석</button>` : ''}
          <button class="btn sm ghost danger" data-remove="${v.id}">삭제</button>
        </div>
        ${v.analysis ? `<div class="voice-detail hidden" id="detail-${v.id}">${voiceDetail(v.analysis)}</div>` : ''}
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
  if (b.dataset.detail) $('#detail-' + b.dataset.detail)?.classList.toggle('hidden');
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

// ================= 3. API =================
const keyScope = { all: true, ids: new Set() };
function renderKeyVoices() {
  const ids = S.voices.map((v) => v.id);
  keyScope.ids = new Set([...keyScope.ids].filter((id) => ids.includes(id)));
  if (!keyScope.ids.size) keyScope.all = true;
  $('#keyVoices').innerHTML =
    `<button type="button" data-all="1" class="${keyScope.all ? 'on' : ''}">모든 목소리</button>` +
    S.voices.map((v) => `<button type="button" data-vid="${v.id}" class="${!keyScope.all && keyScope.ids.has(v.id) ? 'on' : ''}">${esc(v.name)}</button>`).join('');
}
$('#keyVoices').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.all) { keyScope.all = true; keyScope.ids.clear(); }
  else {
    keyScope.all = false;
    keyScope.ids.has(b.dataset.vid) ? keyScope.ids.delete(b.dataset.vid) : keyScope.ids.add(b.dataset.vid);
    if (!keyScope.ids.size) keyScope.all = true;
  }
  renderKeyVoices();
});

async function loadKeys() {
  try {
    renderKeyVoices();
    const { keys } = await (await api('/api/keys')).json();
    const scope = (k) => {
      if (k.allVoices !== false) return '모든 목소리';
      const names = (k.voiceIds || []).map((id) => S.voices.find((v) => v.id === id)?.name).filter(Boolean);
      if (!names.length) return '쓸 수 있는 목소리 없음';
      return names.join(', ') + (names.length === 1 ? ' 전용' : '');
    };
    $('#keyList').innerHTML = keys.length
      ? keys.map((k) => `<div class="key-row"><div><b>${esc(k.name)}</b><div class="muted small"><code>${esc(k.prefix)}…</code> · ${new Date(k.createdAt).toLocaleDateString('ko-KR')} 생성 · ${k.uses || 0}회 사용</div>
          <div class="small">🎙 ${esc(scope(k))}</div></div>
          <button class="btn sm ghost danger" data-key-del="${k.id}">삭제</button></div>`).join('')
      : '<div class="empty">아직 만든 키가 없어요</div>';
  } catch (err) {
    toast(err.message, true);
  }
}
$('#keyCreate').addEventListener('click', async () => {
  try {
    const k = await (await api('/api/keys', { method: 'POST', json: { name: $('#keyName').value.trim(), voice_ids: keyScope.all ? null : [...keyScope.ids] } })).json();
    $('#keyName').value = '';
    keyScope.all = true; keyScope.ids.clear(); renderKeyVoices();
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

$('#diagBtn').addEventListener('click', async () => {
  const btn = $('#diagBtn');
  busy(btn, true);
  $('#diagOut').textContent = '확인하는 중… (최대 40초쯤 걸려요)';
  try {
    const d = await (await api('/api/diag')).json();
    const row = (name, r) => {
      const icon = r.ok === true ? '✅' : r.ok === false ? '❌' : '➖';
      return `<div style="margin:4px 0">${icon} <b>${name}</b> · ${esc(r.message)}${r.ms != null ? ` <span class="muted">(${(r.ms / 1000).toFixed(1)}초)</span>` : ''}</div>`;
    };
    const tts = d.tts.map((r) => row(`말하기 시험 · ${esc(r.model || d.ttsModel)}${r.current ? ' (지금 쓰는 모델)' : ''}`, r)).join('');
    const okAlt = d.tts.find((r) => r.ok && !r.current);
    const advice = okAlt && d.tts.find((r) => r.current && r.ok === false)
      ? `<div class="banner-ok" style="margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--ok-bg)">👉 <b>${esc(okAlt.model)}</b> 는 되네요. Railway → Variables 에서 <span class="inline-code">FISH_TTS_MODEL</span> 을 <span class="inline-code">${esc(okAlt.model)}</span> 로 바꿔 보세요.${okAlt.model === 's3-pro' ? ' (유료 모델이라 크레딧이 조금 들어요)' : ''}</div>`
      : '';
    $('#diagOut').innerHTML = row('Fish Audio 키', d.fish) + tts + row('Groq 키', d.groq) + advice +
      `<div class="muted" style="margin-top:6px">현재 모델: ${esc(d.ttsModel)} · 말하기 제한시간 ${d.timeoutSec}초</div>`;
  } catch (err) {
    $('#diagOut').textContent = err.message;
  } finally {
    busy(btn, false);
  }
});

$('#apiVoice').addEventListener('change', () => renderDocs());

function renderDocs() {
  const base = location.origin;
  const sel = $('#apiVoice');
  const prev = sel.value;
  sel.innerHTML = S.voices.length
    ? S.voices.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')
    : '<option value="">(먼저 목소리를 등록해 주세요)</option>';
  if (S.voices.some((v) => v.id === prev)) sel.value = prev;
  const vid = sel.value || 'voice_xxxxxxxx';
  $('#apiVoiceId').innerHTML = sel.value
    ? `이 목소리의 <span class="inline-code">voice_id</span>: <code>${esc(vid)}</code> <button class="btn sm ghost" id="copyVid" type="button">복사</button>`
    : '';
  if (sel.value) $('#copyVid').onclick = () => copy(vid);
  const code = (s) => `<pre><button class="copy">복사</button><code>${esc(s.trim())}</code></pre>`;
  const ep = (m, path, desc, body) => `<div class="endpoint"><h4><span class="method ${m === 'WS' ? 'ws' : ''}">${m}</span><code>${path}</code></h4><p>${desc}</p>${body}</div>`;
  $('#apiDocs').innerHTML = [
    `<p class="small" style="margin:0 0 6px">모든 요청에 <span class="inline-code">Authorization: Bearer vt_...</span> 헤더를 넣어요. 주소: <span class="inline-code">${esc(base)}</span></p>`,
    ep('GET', '/v1/voices', '등록된 목소리 목록. 여기서 <span class="inline-code">voice_id</span>를 확인해요. (키에 목소리를 제한했다면 그 목소리만 보여요)', code(`curl ${base}/v1/voices \\\n  -H "Authorization: Bearer $VOICETWIN_KEY"`)),
    ep('POST', '/v1/tts', '텍스트 → 복제 목소리 mp3. <span class="inline-code">voice_id</span>로 <b>어떤 목소리로 읽을지</b> 정해요. <span class="inline-code">speed</span> 0.5~2, <span class="inline-code">format</span> mp3·wav·opus', code(`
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
    ep('POST', '/v1/transcribe', '녹음 → 글 (multipart, 필드 <span class="inline-code">audio</span>, 선택 <span class="inline-code">language</span>=ko·en·auto)', code(`
curl ${base}/v1/transcribe \\
  -H "Authorization: Bearer $VOICETWIN_KEY" \\
  -F audio=@voice.m4a -F language=ko`)),
  ].join('');
  $('#apiDocs').querySelectorAll('pre .copy').forEach((b) => (b.onclick = () => copy(b.nextElementSibling.textContent)));
}

renderScripts();
renderAnalysis();
init().catch((e) => toast('서버에 연결하지 못했어요: ' + e.message, true));
