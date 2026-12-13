// 목소리 분석 (브라우저에서 바로 계산) + WAV 변환
// - 음높이(F0): 정규화 자기상관
// - 음색: FFT 스펙트럼(평균 주파수 분포, 무게중심, 고음/저음 에너지 비율)
// - 맑기: 자기상관 최고점으로 구한 배음 대 잡음비(HNR) 추정
// - 말 습관: 쉼, 음량 강약, 문장 끝 억양
// 모두 추정치이며, 의료·음성학 검사용이 아님
(function () {
  const TARGET_SR = 16000; // 분석용 16kHz
  const FRAME = 1024; // 64ms
  const HOP = 256; // 16ms 간격
  const F0_MIN = 65;
  const F0_MAX = 450;
  const NFFT = 1024;

  // ---------- FFT 준비 ----------
  const hann = new Float32Array(NFFT).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (NFFT - 1)));
  const rev = new Uint32Array(NFFT);
  const BITS = Math.log2(NFFT);
  for (let i = 0; i < NFFT; i++) {
    let r = 0;
    for (let b = 0; b < BITS; b++) r = (r << 1) | ((i >> b) & 1);
    rev[i] = r;
  }
  const cosT = new Float64Array(NFFT / 2).map((_, k) => Math.cos((2 * Math.PI * k) / NFFT));
  const sinT = new Float64Array(NFFT / 2).map((_, k) => Math.sin((2 * Math.PI * k) / NFFT));
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);

  function powerSpectrum(y, start, out) {
    for (let i = 0; i < NFFT; i++) {
      re[rev[i]] = y[start + i] * hann[i];
      im[rev[i]] = 0;
    }
    for (let size = 2; size <= NFFT; size <<= 1) {
      const half = size >> 1;
      const step = NFFT / size;
      for (let i = 0; i < NFFT; i += size) {
        for (let j = 0; j < half; j++) {
          const k = j * step;
          const a = i + j, b = a + half;
          const tr = re[b] * cosT[k] + im[b] * sinT[k];
          const ti = im[b] * cosT[k] - re[b] * sinT[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let k = 0; k <= NFFT / 2; k++) out[k] = re[k] * re[k] + im[k] * im[k];
  }

  // ---------- 도구 ----------
  function toMono(buf) {
    const n = buf.length;
    const out = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
    }
    return out;
  }

  function downsample(x, sr) {
    const ratio = sr / TARGET_SR;
    if (ratio <= 1) return { y: x, sr };
    const n = Math.floor(x.length / ratio);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio);
      const b = Math.min(x.length, Math.floor((i + 1) * ratio));
      let s = 0;
      for (let j = a; j < b; j++) s += x[j];
      y[i] = s / Math.max(1, b - a);
    }
    return { y, sr: TARGET_SR };
  }

  const pct = (arr, p) => {
    if (!arr.length) return null;
    const s = Float64Array.from(arr).sort();
    return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
  };
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const sd = (a) => {
    const m = mean(a);
    return a.length ? Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length) : null;
  };
  const db = (r) => 20 * Math.log10(Math.max(r, 1e-6));
  const round = (v, d = 0) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(d));

  // ---------- 녹음 1개 분석 ----------
  function analyzeBuffer(audioBuffer) {
    const mono = toMono(audioBuffer);
    let clipped = 0;
    for (let i = 0; i < mono.length; i++) if (Math.abs(mono[i]) > 0.985) clipped++;

    const ds = downsample(mono, audioBuffer.sampleRate);
    const sr = ds.sr;
    const y = ds.y.subarray(0, Math.min(ds.y.length, sr * 120)); // 최대 2분
    const minLag = Math.floor(sr / F0_MAX);
    const maxLag = Math.ceil(sr / F0_MIN);
    const r = new Float32Array(maxLag + 2);
    const spec = new Float64Array(NFFT / 2 + 1);
    const ltas = new Float64Array(NFFT / 2 + 1);
    const binHz = sr / NFFT;

    const frames = [];
    for (let start = 0; start + FRAME + maxLag < y.length; start += HOP) {
      let e = 0;
      for (let i = 0; i < FRAME; i++) e += y[start + i] * y[start + i];
      frames.push({ t: start / sr, rms: Math.sqrt(e / FRAME), f0: null, clarity: null, speech: false });
    }

    const rmsDb = frames.map((f) => db(f.rms));
    const noiseDb = pct(rmsDb, 10) ?? -90;
    const peakDb = pct(rmsDb, 95) ?? -90;
    const gateDb = Math.max(noiseDb + 8, peakDb - 30, -55);

    const centroids = [];
    let lowE = 0, highE = 0, ltasCount = 0;

    frames.forEach((f, idx) => {
      if (rmsDb[idx] < gateDb) return;
      f.speech = true;
      const start = idx * HOP;

      // 음색: 말하는 구간 2프레임마다 스펙트럼
      if (idx % 2 === 0) {
        powerSpectrum(y, start, spec);
        let num = 0, den = 0;
        for (let k = 1; k <= NFFT / 2; k++) {
          const hz = k * binHz;
          ltas[k] += spec[k];
          if (hz >= 80 && hz <= 8000) { num += hz * spec[k]; den += spec[k]; }
          if (hz >= 80 && hz < 1000) lowE += spec[k];
          else if (hz >= 1000 && hz <= 5000) highE += spec[k];
        }
        ltasCount++;
        if (den > 0) centroids.push(num / den);
      }

      // 음높이: 정규화 자기상관
      let best = 0;
      for (let lag = minLag; lag <= maxLag; lag++) {
        let num = 0, e1 = 0, e2 = 0;
        for (let i = 0; i < FRAME; i++) {
          const a = y[start + i], b = y[start + i + lag];
          num += a * b; e1 += a * a; e2 += b * b;
        }
        r[lag] = num / (Math.sqrt(e1 * e2) + 1e-9);
        if (r[lag] > best) best = r[lag];
      }
      if (best < 0.6) return; // 자음·잡음
      for (let lag = minLag + 1; lag < maxLag; lag++) {
        if (r[lag] >= best * 0.9 && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) {
          const a = r[lag - 1], b = r[lag], c = r[lag + 1];
          const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
          f.f0 = sr / (lag + (Number.isFinite(shift) ? shift : 0));
          f.clarity = b;
          break;
        }
      }
    });

    // 튀는 음높이(옥타브 오류) 정리
    const raw = frames.filter((f) => f.f0).map((f) => f.f0);
    const med0 = pct(raw, 50);
    if (med0) frames.forEach((f) => { if (f.f0 && (f.f0 < med0 * 0.55 || f.f0 > med0 * 1.9)) { f.f0 = null; f.clarity = null; } });

    // 맑기(HNR 추정), 음높이 흔들림(프레임 간 변화)
    const hnrs = [];
    const jitters = [];
    frames.forEach((f, i) => {
      if (!f.f0) return;
      const c = Math.min(0.995, Math.max(0.5, f.clarity));
      hnrs.push(10 * Math.log10(c / (1 - c)));
      const p = frames[i - 1];
      if (p?.f0) jitters.push((Math.abs(f.f0 - p.f0) / ((f.f0 + p.f0) / 2)) * 100);
    });

    // 쉼: 말 시작~끝 사이의 0.2초 이상 조용한 구간
    const first = frames.findIndex((f) => f.speech);
    let last = -1;
    for (let i = frames.length - 1; i >= 0; i--) if (frames[i].speech) { last = i; break; }
    const pauses = [];
    if (first >= 0) {
      let run = 0;
      for (let i = first; i <= last; i++) {
        if (!frames[i].speech) run++;
        else {
          // 분석 창(64ms)이 쉼 양끝에 걸치는 만큼 보정
          const sec = run ? (run * HOP + FRAME - HOP) / sr : 0;
          if (sec >= 0.2) pauses.push(sec);
          run = 0;
        }
      }
    }

    // 문장 끝 억양: 마지막 0.6초 안의 유성음 기울기 (반음)
    let endChange = null;
    if (last >= 0) {
      const from = last - Math.round((0.6 * sr) / HOP);
      const pts = frames.slice(Math.max(0, from), last + 1).filter((f) => f.f0);
      if (pts.length >= 5) {
        const ref = pts[0].f0;
        const xs = pts.map((p) => p.t), ys = pts.map((p) => 12 * Math.log2(p.f0 / ref));
        const mx = mean(xs), my = mean(ys);
        let nu = 0, de = 0;
        xs.forEach((x, i) => { nu += (x - mx) * (ys[i] - my); de += (x - mx) ** 2; });
        const slope = de ? nu / de : 0;
        endChange = slope * (xs[xs.length - 1] - xs[0]);
      }
    }

    for (let k = 0; k < ltas.length; k++) ltas[k] = ltasCount ? ltas[k] / ltasCount : 0;
    const speechCount = frames.filter((f) => f.speech).length;
    const speechSpan = first >= 0 ? ((last - first + 1) * HOP) / sr : 0;

    return {
      duration: audioBuffer.duration,
      frames: frames.map((f) => ({ t: f.t, f0: f.f0 })),
      speechSeconds: (speechCount * HOP) / sr,
      voicedSeconds: (frames.filter((f) => f.f0).length * HOP) / sr,
      speechSpan,
      gateDb, noiseDb, peakDb,
      clipRatio: clipped / Math.max(1, mono.length),
      speechDbs: rmsDb.filter((d, i) => frames[i].speech),
      ltas, binHz, ltasCount, centroids, lowE, highE,
      hnrs, jitters, pauses, endChange,
    };
  }

  // ---------- 라벨 ----------
  const L = {
    register: (hz) => hz == null ? '-' : hz < 110 ? '아주 낮은 음역' : hz < 150 ? '낮은 음역' : hz < 200 ? '중간 음역' : hz < 260 ? '높은 음역' : '아주 높은 음역',
    intonation: (s) => s == null ? '-' : s < 1.8 ? '차분하고 평평한 억양' : s < 3.2 ? '자연스러운 억양' : '오르내림이 큰 생생한 억양',
    pace: (r) => !r ? '-' : r < 4 ? '천천히 또박또박' : r < 6 ? '보통 속도' : '빠른 편',
    timbre: (c) => c == null ? '-' : c < 800 ? '따뜻하고 부드러운 음색' : c < 1300 ? '균형 잡힌 음색' : '밝고 또렷한 음색',
    clarity: (h) => h == null ? '-' : h >= 15 ? '맑은 목소리' : h >= 10 ? '보통' : '허스키하거나 숨소리가 섞인 편',
    stability: (j) => j == null ? '-' : j < 1.5 ? '안정적' : j < 3 ? '보통' : '흔들림이 있는 편',
    dynamics: (s) => s == null ? '-' : s < 4 ? '크기가 일정함' : s < 7 ? '자연스러운 강약' : '강약이 큼',
    pauses: (n) => n == null ? '-' : n < 8 ? '쉼 없이 이어 말함' : n < 20 ? '적당히 끊어 말함' : '자주 쉬어 감',
    ending: (c) => c == null ? null : c > 1.5 ? 'up' : c < -1.5 ? 'down' : 'flat',
  };
  const ENDING_KO = { up: '올라감 ↗', down: '내려감 ↘', flat: '평평 →' };

  function countSyllables(t) {
    const hangul = (t.match(/[가-힣]/g) || []).length;
    const latin = (t.match(/[A-Za-z]+/g) || []).reduce((a, w) => a + Math.max(1, Math.round(w.length / 3)), 0);
    const digits = (t.match(/\d/g) || []).length;
    return hangul + latin + digits;
  }

  // ---------- 여러 녹음 합쳐서 요약 ----------
  function summarize(results, transcripts = [], labels = []) {
    if (!results.length) return null;
    const f0s = [], hnrs = [], jitters = [], cents = [], dbs = [], pauses = [];
    let speech = 0, voiced = 0, duration = 0, clipSec = 0, span = 0, lowE = 0, highE = 0;
    const noise = [], peak = [];
    const nb = results[0].ltas.length;
    const ltas = new Float64Array(nb);
    let ltasN = 0;

    for (const r of results) {
      r.frames.forEach((f) => f.f0 && f0s.push(f.f0));
      hnrs.push(...r.hnrs); jitters.push(...r.jitters); cents.push(...r.centroids);
      dbs.push(...r.speechDbs); pauses.push(...r.pauses);
      speech += r.speechSeconds; voiced += r.voicedSeconds; duration += r.duration; span += r.speechSpan;
      clipSec += r.clipRatio * r.duration;
      lowE += r.lowE; highE += r.highE;
      noise.push(r.noiseDb); peak.push(r.peakDb);
      if (r.ltasCount) { for (let k = 0; k < nb; k++) ltas[k] += r.ltas[k] * r.ltasCount; ltasN += r.ltasCount; }
    }

    const median = pct(f0s, 50), p10 = pct(f0s, 10), p90 = pct(f0s, 90);
    const semis = median ? f0s.map((f) => 12 * Math.log2(f / median)) : [];
    const intonSd = semis.length ? sd(semis) : null;

    const syl = transcripts.reduce((a, t) => a + countSyllables(t || ''), 0);
    const transSpeech = results.reduce((a, r, i) => a + (transcripts[i] ? r.speechSeconds : 0), 0);
    const rate = syl && transSpeech > 1 ? syl / transSpeech : null;

    const centroid = pct(cents, 50);
    const hnr = pct(hnrs, 50);
    const jitter = pct(jitters, 50);
    const loudSd = sd(dbs);
    const pausesPerMin = span > 3 ? pauses.length / (span / 60) : null;
    const tilt = lowE > 0 && highE > 0 ? 10 * Math.log10(highE / lowE) : null;
    const snr = Math.min(...peak) - Math.max(...noise);
    const clipPct = (clipSec / Math.max(duration, 0.001)) * 100;

    const endings = results.map((r) => L.ending(r.endChange));
    const endCount = { up: 0, down: 0, flat: 0 };
    endings.forEach((e) => e && endCount[e]++);

    const perTake = results.map((r, i) => {
      const fs = r.frames.filter((f) => f.f0).map((f) => f.f0);
      const s = transcripts[i] ? countSyllables(transcripts[i]) : 0;
      return {
        label: labels[i] || `녹음 ${i + 1}`,
        duration: round(r.duration, 1),
        pitchHz: round(pct(fs, 50)),
        rate: s && r.speechSeconds > 0.8 ? round(s / r.speechSeconds, 1) : null,
        ending: endings[i],
        endingKo: endings[i] ? ENDING_KO[endings[i]] : '-',
        transcript: transcripts[i] || '',
      };
    });

    // 복제 준비도 (100점)
    const parts = {
      length: Math.min(1, speech / 45) * 40,
      quality: Math.min(1, Math.max(0, (snr - 15) / 25)) * 25,
      clipping: clipPct < 0.05 ? 15 : clipPct < 0.5 ? 8 : 0,
      variety: Math.min(1, results.length / 6) * 10 + (endCount.up && endCount.down ? 10 : endCount.up || endCount.down ? 5 : 0),
    };
    const readiness = Math.round(parts.length + parts.quality + parts.clipping + parts.variety);
    const tips = [];
    if (speech < 45) tips.push(`실제로 말한 시간이 ${speech.toFixed(0)}초예요. 45초 이상이면 훨씬 비슷해져요.`);
    if (snr < 25) tips.push('배경 잡음이 들어갔어요. 조용한 방에서 다시 녹음해 보세요.');
    if (clipPct >= 0.05) tips.push('소리가 너무 커서 찢어진 부분이 있어요. 마이크에서 조금 떨어져 주세요.');
    if (Math.max(...peak) < -32) tips.push('소리가 작아요. 마이크에 조금 더 가까이 말해 주세요.');
    if (!(endCount.up && endCount.down)) tips.push('질문(끝이 올라가는 말)과 평서문(끝이 내려가는 말)을 둘 다 녹음하면 억양까지 잘 따라 해요.');

    const reg = L.register(median), tim = L.timbre(centroid), into = L.intonation(intonSd), pace = L.pace(rate);
    const paceText = { '천천히 또박또박': '천천히 또박또박', '보통 속도': '보통 속도로', '빠른 편': '빠르게' }[pace];
    const clarityText = hnr == null ? null : hnr >= 15 ? '맑은' : hnr >= 10 ? '맑기가 보통인' : '허스키하거나 숨소리가 섞인';
    const stabText = jitter == null ? '' : jitter < 1.5 ? '음높이는 안정적이에요.' : jitter < 3 ? '음높이 흔들림은 보통이에요.' : '음높이에 흔들림이 조금 있는 편이에요.';
    const profile = median
      ? `${reg}의 ${tim}이고, ${into}${paceText ? `으로 ${paceText} 말하는` : '을 가진'} 목소리예요.` +
        (clarityText ? ` 소리는 ${clarityText} 편이고, ${stabText}` : '')
      : '목소리(유성음)를 충분히 찾지 못했어요. 조금 더 길게 녹음해 주세요.';

    // 차트용 데이터
    const histEdges = [];
    for (let f = 60; f <= 420; f *= 2 ** (1 / 6)) histEdges.push(f); // 2반음 간격
    const hist = new Array(histEdges.length - 1).fill(0);
    f0s.forEach((f) => { for (let i = 0; i < hist.length; i++) if (f >= histEdges[i] && f < histEdges[i + 1]) { hist[i]++; break; } });
    const binHz = results[0].binHz;
    const bands = [];
    for (let lo = 80; lo < 7800; lo *= 2 ** (1 / 6)) {
      const hi = lo * 2 ** (1 / 6);
      let s = 0, n = 0;
      for (let k = Math.ceil(lo / binHz); k * binHz < hi && k < nb; k++) { s += ltasN ? ltas[k] / ltasN : 0; n++; }
      if (n) bands.push({ hz: Math.sqrt(lo * hi), db: 10 * Math.log10(s / n + 1e-12) });
    }

    return {
      profile,
      readiness, readinessParts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])), tips,
      duration: round(duration, 1), speechSeconds: round(speech, 1), voicedRatio: round(speech ? (voiced / speech) * 100 : null),
      pitchMedianHz: round(median), pitchLowHz: round(p10), pitchHighHz: round(p90),
      pitchRangeSemitones: p10 && p90 ? round(12 * Math.log2(p90 / p10), 1) : null,
      intonationSd: round(intonSd, 2), register: reg, intonation: into,
      syllablesPerSec: round(rate, 1), pace,
      centroidHz: round(centroid), timbre: tim, tiltDb: round(tilt, 1),
      hnrDb: round(hnr, 1), clarity: L.clarity(hnr),
      jitterPct: round(jitter, 2), stability: L.stability(jitter),
      loudnessDb: round(Math.max(...peak), 1), loudnessSd: round(loudSd, 1), dynamics: L.dynamics(loudSd),
      pauseCount: pauses.length, pauseAvg: round(mean(pauses), 2), pausesPerMin: round(pausesPerMin, 1), pauseStyle: L.pauses(pausesPerMin),
      endings: endCount,
      snrDb: Number.isFinite(snr) ? round(snr, 1) : null, clipPercent: round(clipPct, 2),
      perTake,
      charts: { hist, histEdges, bands },
    };
  }

  // ---------- WAV / 무음 자르기 ----------
  function encodeWav(audioBuffer) {
    const data = toMono(audioBuffer);
    const sr = audioBuffer.sampleRate;
    const buf = new ArrayBuffer(44 + data.length * 2);
    const v = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + data.length * 2, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, data.length * 2, true);
    for (let i = 0; i < data.length; i++) {
      const s = Math.max(-1, Math.min(1, data[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function trimSilence(audioBuffer, ctx) {
    const mono = toMono(audioBuffer);
    const sr = audioBuffer.sampleRate;
    const win = Math.floor(sr * 0.02);
    let peakAmp = 0;
    for (let i = 0; i < mono.length; i++) peakAmp = Math.max(peakAmp, Math.abs(mono[i]));
    const thr = Math.max(0.01, peakAmp * 0.06);
    const active = (i) => {
      let s = 0;
      for (let j = i; j < Math.min(mono.length, i + win); j++) s += mono[j] * mono[j];
      return Math.sqrt(s / win) > thr;
    };
    let a = 0, b = mono.length - win;
    while (a < b && !active(a)) a += win;
    while (b > a && !active(b)) b -= win;
    a = Math.max(0, a - Math.floor(sr * 0.25));
    b = Math.min(mono.length, b + win + Math.floor(sr * 0.35));
    if (b - a < sr * 0.5) return audioBuffer;
    const out = ctx.createBuffer(1, b - a, sr);
    out.copyToChannel(mono.subarray(a, b), 0);
    return out;
  }

  window.VT = { analyzeBuffer, summarize, encodeWav, trimSilence, countSyllables };
})();
