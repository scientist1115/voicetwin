// 목소리 분석 (브라우저에서 바로 계산) + WAV 변환
// 음높이: 자기상관(autocorrelation)으로 프레임마다 기본 주파수(F0)를 찾음
(function () {
  const TARGET_SR = 16000; // 분석용으로 16kHz로 줄여서 계산을 빠르게
  const FRAME = 1024; // 약 64ms
  const HOP = 256; // 16ms 간격
  const F0_MIN = 65;
  const F0_MAX = 450;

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
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
  };
  const db = (r) => 20 * Math.log10(Math.max(r, 1e-6));

  function analyzeBuffer(audioBuffer) {
    const mono = toMono(audioBuffer);
    let clipped = 0;
    for (let i = 0; i < mono.length; i++) if (Math.abs(mono[i]) > 0.985) clipped++;

    const ds = downsample(mono, audioBuffer.sampleRate);
    const sr = ds.sr;
    const y = ds.y.subarray(0, Math.min(ds.y.length, sr * 120)); // 최대 2분만 분석
    const minLag = Math.floor(sr / F0_MAX);
    const maxLag = Math.ceil(sr / F0_MIN);
    const frames = [];
    const r = new Float32Array(maxLag + 2);

    for (let start = 0; start + FRAME + maxLag < y.length; start += HOP) {
      let energy = 0;
      for (let i = 0; i < FRAME; i++) energy += y[start + i] * y[start + i];
      const rms = Math.sqrt(energy / FRAME);
      frames.push({ t: start / sr, rms, f0: null });
    }

    const rmsDb = frames.map((f) => db(f.rms));
    const noiseDb = pct(rmsDb, 10) ?? -90;
    const peakDb = pct(rmsDb, 95) ?? -90;
    const gateDb = Math.max(noiseDb + 8, peakDb - 30, -55);

    frames.forEach((f, idx) => {
      if (db(f.rms) < gateDb) return;
      const start = idx * HOP;
      // 정규화 자기상관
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
      if (best < 0.6) return; // 목소리가 아닌 소리(자음, 잡음)
      // 옥타브 오류를 줄이려고, 최고점의 90% 이상인 첫 번째 봉우리를 선택
      for (let lag = minLag + 1; lag < maxLag; lag++) {
        if (r[lag] >= best * 0.9 && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) {
          const a = r[lag - 1], b = r[lag], c = r[lag + 1];
          const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
          f.f0 = sr / (lag + (Number.isFinite(shift) ? shift : 0));
          break;
        }
      }
    });

    // 튀는 값 정리: 중앙값의 절반~2배 밖이면 버림
    const raw = frames.filter((f) => f.f0).map((f) => f.f0);
    const med0 = pct(raw, 50);
    if (med0) frames.forEach((f) => { if (f.f0 && (f.f0 < med0 * 0.55 || f.f0 > med0 * 1.9)) f.f0 = null; });

    const speechFrames = frames.filter((f) => db(f.rms) >= gateDb).length;
    return {
      duration: audioBuffer.duration,
      frames,
      gateDb,
      noiseDb,
      peakDb,
      clipRatio: clipped / Math.max(1, mono.length),
      speechSeconds: (speechFrames * HOP) / sr,
    };
  }

  // 여러 녹음 분석 결과를 합쳐서 요약
  function summarize(results, transcripts = []) {
    if (!results.length) return null;
    const f0s = [];
    let speechSeconds = 0, duration = 0, clip = 0, samples = 0;
    const noise = [], peak = [];
    for (const r of results) {
      r.frames.forEach((f) => f.f0 && f0s.push(f.f0));
      speechSeconds += r.speechSeconds;
      duration += r.duration;
      clip += r.clipRatio * r.duration;
      samples += r.duration;
      noise.push(r.noiseDb);
      peak.push(r.peakDb);
    }
    const median = pct(f0s, 50);
    const p10 = pct(f0s, 10);
    const p90 = pct(f0s, 90);
    const semis = median ? f0s.map((f) => 12 * Math.log2(f / median)) : [];
    const meanS = semis.reduce((a, b) => a + b, 0) / Math.max(1, semis.length);
    const sdSemi = Math.sqrt(semis.reduce((a, b) => a + (b - meanS) ** 2, 0) / Math.max(1, semis.length));

    const syllables = transcripts.reduce((a, t) => a + countSyllables(t || ''), 0);
    const transcribedSpeech = results.reduce((a, r, i) => a + (transcripts[i] ? r.speechSeconds : 0), 0);
    const rate = syllables && transcribedSpeech > 1 ? syllables / transcribedSpeech : null;

    const snr = Math.min(...peak) - Math.max(...noise);
    return {
      duration: +duration.toFixed(1),
      speechSeconds: +speechSeconds.toFixed(1),
      pitchMedianHz: median ? Math.round(median) : null,
      pitchLowHz: p10 ? Math.round(p10) : null,
      pitchHighHz: p90 ? Math.round(p90) : null,
      pitchRangeSemitones: p10 && p90 ? +(12 * Math.log2(p90 / p10)).toFixed(1) : null,
      intonationSd: semis.length ? +sdSemi.toFixed(2) : null,
      register: registerLabel(median),
      intonation: intonationLabel(semis.length ? sdSemi : null),
      syllablesPerSec: rate ? +rate.toFixed(1) : null,
      pace: paceLabel(rate),
      loudnessDb: +Math.max(...peak).toFixed(1),
      snrDb: Number.isFinite(snr) ? +snr.toFixed(1) : null,
      clipPercent: +((clip / Math.max(samples, 0.001)) * 100).toFixed(2),
    };
  }

  function registerLabel(hz) {
    if (!hz) return '-';
    if (hz < 110) return '아주 낮은 음역';
    if (hz < 150) return '낮은 음역';
    if (hz < 200) return '중간 음역';
    if (hz < 260) return '높은 음역';
    return '아주 높은 음역';
  }
  function intonationLabel(sd) {
    if (sd == null) return '-';
    if (sd < 1.8) return '차분하고 평평한 억양';
    if (sd < 3.2) return '자연스러운 억양';
    return '오르내림이 큰 생생한 억양';
  }
  function paceLabel(r) {
    if (!r) return '-';
    if (r < 4) return '천천히 또박또박';
    if (r < 6) return '보통 속도';
    return '빠른 편';
  }

  function countSyllables(t) {
    const hangul = (t.match(/[가-힣]/g) || []).length;
    const latinWords = (t.match(/[A-Za-z]+/g) || []).reduce((a, w) => a + Math.max(1, Math.round(w.length / 3)), 0);
    const digits = (t.match(/\d/g) || []).length;
    return hangul + latinWords + digits;
  }

  // 녹음을 16비트 모노 WAV로 (Fish Audio는 webm을 못 받아서 변환)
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

  // 앞뒤 무음을 잘라냄 (복제 품질에 도움)
  function trimSilence(audioBuffer, ctx) {
    const mono = toMono(audioBuffer);
    const sr = audioBuffer.sampleRate;
    const win = Math.floor(sr * 0.02);
    let peak = 0;
    for (let i = 0; i < mono.length; i++) peak = Math.max(peak, Math.abs(mono[i]));
    const thr = Math.max(0.01, peak * 0.06);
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
