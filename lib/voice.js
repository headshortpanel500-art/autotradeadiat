// language: JavaScript, file: lib/voice.js — WhatsApp AI voice-call audio helpers
// PCM format at the baileys-voip boundary: s16le, mono, 16 kHz, 20 ms frames (320 samples / 640 bytes).
// TTS runs through Edge neural voices (MP3 -> mpg123 WASM -> PCM) with Gemini TTS as fallback; no ffmpeg.
'use strict';

const SAMPLE_RATE = 16000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;
const FRAME_BYTES = FRAME_SAMPLES * 2;

function clampInt16(v) {
  return v > 32767 ? 32767 : (v < -32768 ? -32768 : v);
}

function pcmToWav(pcm, sampleRate) {
  const rate = sampleRate || SAMPLE_RATE;
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const y = (x * x) / 4;
  for (let k = 1; k < 40; k++) {
    term *= y / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

function sinc(x) {
  if (!x) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

const RESAMPLE_CACHE = new Map();

function resampleKernel(half, beta, fc, bucket, steps) {
  const key = half + '|' + beta + '|' + fc.toFixed(4) + '|' + steps + '|' + bucket;
  let k = RESAMPLE_CACHE.get(key);
  if (k) return k;
  const frac = bucket / steps;
  const twoFc = 2 * fc;
  const i0Beta = besselI0(beta);
  const w = new Float64Array(half * 2);
  let sum = 0;
  for (let idx = 0; idx < half * 2; idx++) {
    const m = idx - half; // index 0 => m=-half ... index 2*half-1 => m=half-1
    const d = frac + m;
    const t = d / half;
    if (t <= -1 || t >= 1) continue;
    const win = besselI0(beta * Math.sqrt(1 - t * t)) / i0Beta;
    const val = twoFc * sinc(twoFc * d) * win;
    w[idx] = val;
    sum += val;
  }
  if (Math.abs(sum) > 1e-9) {
    for (let idx = 0; idx < w.length; idx++) w[idx] /= sum;
  }
  RESAMPLE_CACHE.set(key, w);
  return w;
}

// Band-limited resampler: Kaiser-windowed sinc FIR around the destination Nyquist.
// A plain linear interpolator folds 8-12 kHz back into 4-8 kHz on 24k->16k, which is what makes
// Edge TTS speech sound harsh/garble through WhatsApp's 16 kHz MLow codec.
function resampleInt16Mono(pcm, srcRate, dstRate) {
  if (!pcm || !pcm.length) return Buffer.alloc(0);
  if (!srcRate || srcRate === dstRate) return Buffer.from(pcm);
  const inSamples = Math.floor(pcm.length / 2);
  if (!inSamples) return Buffer.alloc(0);
  const outSamples = Math.max(1, Math.round((inSamples * dstRate) / srcRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = srcRate / dstRate;
  const half = 24;
  const beta = 8;
  const fc = 0.5 * Math.min(1, dstRate / srcRate) * 0.9; // cutoff as cycles per source sample
  const steps = 128;
  const src = new Float64Array(inSamples);
  for (let j = 0; j < inSamples; j++) src[j] = pcm.readInt16LE(j * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const center = Math.floor(pos);
    const bucket = Math.min(steps - 1, Math.round((pos - center) * steps));
    const w = resampleKernel(half, beta, fc, bucket, steps);
    const lo = Math.max(0, center - half + 1);
    const hi = Math.min(inSamples - 1, center + half);
    let acc = 0;
    for (let j = lo; j <= hi; j++) {
      const idx = (center - j) + half;
      acc += src[j] * w[idx];
    }
    out.writeInt16LE(clampInt16(Math.round(acc)), i * 2);
  }
  return out;
}

// Stateful streaming version of the band-limited resampler for live model audio chunks:
// keeps phase + half-kernel history across chunks so chunk boundaries never dip or click.
class StreamingResampler {
  constructor(srcRate, dstRate) {
    this.srcRate = Number(srcRate) || SAMPLE_RATE;
    this.dstRate = Number(dstRate) || SAMPLE_RATE;
    this.same = this.srcRate === this.dstRate;
    this.ratio = this.srcRate / this.dstRate;
    this.half = 24;
    this.beta = 8;
    this.fc = 0.5 * Math.min(1, this.dstRate / this.srcRate) * 0.9;
    this.steps = 128;
    this.src = [];
    this.base = 0;
    this.totalIn = 0;
    this.outIndex = 0;
    this.flushed = false;
  }

  push(pcm) {
    if (this.flushed || !pcm || pcm.length < 2) return Buffer.alloc(0);
    if (this.same) return Buffer.from(pcm.subarray(0, pcm.length - (pcm.length % 2)));
    const inSamples = Math.floor(pcm.length / 2);
    for (let i = 0; i < inSamples; i++) this.src.push(pcm.readInt16LE(i * 2));
    this.totalIn += inSamples;
    return this._produce(false);
  }

  flush() {
    if (this.flushed) return Buffer.alloc(0);
    this.flushed = true;
    if (this.same || !this.totalIn) return Buffer.alloc(0);
    return this._produce(true);
  }

  _produce(final) {
    const totalOut = Math.max(1, Math.round((this.totalIn * this.dstRate) / this.srcRate));
    const ratio = this.ratio;
    const half = this.half;
    const steps = this.steps;
    const fc = this.fc;
    const beta = this.beta;
    const out = [];
    const last = this.totalIn - 1;
    while (this.outIndex < totalOut) {
      const pos = this.outIndex * ratio;
      const center = Math.floor(pos);
      if (!final && center + half > last) break;
      const lo = Math.max(0, center - half + 1);
      const hi = final ? Math.min(center + half, last) : center + half;
      const bucket = Math.min(steps - 1, Math.round((pos - center) * steps));
      const w = resampleKernel(half, beta, fc, bucket, steps);
      let acc = 0;
      for (let j = lo; j <= hi; j++) {
        const sample = this.src[j - this.base];
        if (sample === undefined) continue;
        acc += sample * w[(center - j) + half];
      }
      const v = Math.round(acc);
      out.push(v > 32767 ? 32767 : (v < -32768 ? -32768 : v));
      this.outIndex++;
    }
    // Retain half-kernel lookbehind only; drop consumed samples so long calls stay O(1) memory.
    const keepFrom = Math.floor(this.outIndex * ratio) - half + 1;
    if (keepFrom > this.base && this.src.length) {
      const drop = Math.min(keepFrom - this.base, this.src.length);
      if (drop > 0) { this.src.splice(0, drop); this.base += drop; }
    }
    if (final) { this.src = []; this.base = this.totalIn; }
    if (!out.length) return Buffer.alloc(0);
    const buf = Buffer.alloc(out.length * 2);
    for (let i = 0; i < out.length; i++) buf.writeInt16LE(out[i], i * 2);
    return buf;
  }
}

function floatToPcm16k(channelData, srcRate, dstRate) {
  const chs = Array.isArray(channelData) ? channelData : [];
  const n = chs[0] ? chs[0].length : 0;
  if (!n) return Buffer.alloc(0);
  const rate = srcRate || 24000;
  const target = dstRate || SAMPLE_RATE;
  const chCount = chs.length;
  const mono = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let c = 0; c < chCount; c++) sum += chs[c][i] || 0;
    let v = Math.round((sum / chCount) * 32767);
    if (v > 32767) v = 32767;
    if (v < -32768) v = -32768;
    mono.writeInt16LE(v, i * 2);
  }
  return rate === target ? mono : resampleInt16Mono(mono, rate, target);
}

// Speech conditioning before the call codec: trims dead air, fades edges to kill clicks,
// normalizes loudness to a comfortable level, and caps peaks below clipping.
function conditionSpeech(pcm, opts) {
  if (!pcm || pcm.length < 320) return pcm;
  const o = opts || {};
  const rate = o.sampleRate || SAMPLE_RATE;
  const samples = Math.floor(pcm.length / 2);
  const x = new Float64Array(samples);
  for (let i = 0; i < samples; i++) x[i] = pcm.readInt16LE(i * 2) / 32768;
  const frame = Math.max(1, Math.round(rate * 0.01));
  const frameRms = idx => {
    let sum = 0;
    let cnt = 0;
    for (let i = idx; i < Math.min(samples, idx + frame); i++) { sum += x[i] * x[i]; cnt++; }
    return cnt ? Math.sqrt(sum / cnt) : 0;
  };
  const gate = 0.0035;
  let start = 0;
  while (start + frame <= samples && frameRms(start) < gate) start += frame;
  let end = samples;
  while (end - frame >= 0 && frameRms(end - frame) < gate) end -= frame;
  start = Math.max(0, start - Math.round(rate * 0.015));
  end = Math.min(samples, end + Math.round(rate * 0.035));
  if (end - start < Math.round(rate * 0.08)) { start = 0; end = samples; }
  const segLen = end - start;
  const seg = new Float64Array(segLen);
  let sumSq = 0;
  for (let i = 0; i < segLen; i++) { const v = x[start + i]; seg[i] = v; sumSq += v * v; }
  const rms = Math.sqrt(sumSq / Math.max(1, segLen));
  const targetRms = Number(o.rms) || 0.1;
  let gain = rms > 1e-5 ? targetRms / rms : 1;
  gain = Math.max(0.55, Math.min(1.7, gain));
  let peak = 0;
  for (let i = 0; i < segLen; i++) {
    const a = Math.abs(seg[i] * gain);
    if (a > peak) peak = a;
  }
  const maxPeak = 0.86;
  if (peak > maxPeak) gain *= maxPeak / peak;
  const fadeIn = Math.max(1, Math.round(rate * 0.006));
  const fadeOut = Math.max(1, Math.round(rate * 0.012));
  const out = Buffer.alloc(segLen * 2);
  for (let i = 0; i < segLen; i++) {
    let g = gain;
    if (i < fadeIn) g *= i / fadeIn;
    if (i >= segLen - fadeOut) g *= (segLen - 1 - i) / fadeOut;
    const v = Math.round(seg[i] * g * 32768);
    out.writeInt16LE(clampInt16(v), i * 2);
  }
  return out;
}

function decodeWavPcm16(raw) {
  if (!raw || raw.length < 44 || raw.slice(0, 4).toString('ascii') !== 'RIFF') return null;
  let off = 12;
  let channels = 1;
  let sampleRate = 24000;
  let bits = 16;
  let data = null;
  while (off + 8 <= raw.length) {
    const id = raw.slice(off, off + 4).toString('ascii');
    const size = raw.readUInt32LE(off + 4);
    const start = off + 8;
    if (id === 'fmt ' && start + 16 <= raw.length) {
      channels = raw.readUInt16LE(start + 2) || 1;
      sampleRate = raw.readUInt32LE(start + 4) || 24000;
      bits = raw.readUInt16LE(start + 14) || 16;
    } else if (id === 'data') {
      data = raw.slice(start, Math.min(raw.length, start + size));
    }
    off = start + size + (size % 2);
  }
  if (!data || bits !== 16) return null;
  if (channels === 1) return { pcm: data, sampleRate };
  const frames = Math.floor(data.length / (2 * channels));
  const mono = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += data.readInt16LE((i * channels + c) * 2);
    mono.writeInt16LE(clampInt16(Math.round(sum / channels)), i * 2);
  }
  return { pcm: mono, sampleRate };
}

function rmsLevel(frame) {
  const samples = Math.floor(frame.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = frame.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

// Energy VAD with a short pre-roll. Drops frames while disabled (AI is speaking/thinking).
class PcmVad {
  constructor(opts) {
    const o = opts || {};
    this.onUtterance = typeof o.onUtterance === 'function' ? o.onUtterance : () => {};
    this.threshold = Number(o.threshold) || 0.012;
    this.silenceMs = Number(o.silenceMs) || 800;
    this.minSpeechMs = Number(o.minSpeechMs) || 320;
    this.maxSpeechMs = Number(o.maxSpeechMs) || 12000;
    this.prerollMs = Number(o.prerollMs) || 180;
    this.enabled = true;
    this._pending = Buffer.alloc(0);
    this._resetState();
  }

  _resetState() {
    this._pre = [];
    this._preMs = 0;
    this._frames = [];
    this._speaking = false;
    this._speechMs = 0;
    this._silenceMs = 0;
    this._totalMs = 0;
  }

  reset() {
    this._pending = Buffer.alloc(0);
    this._resetState();
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.enabled) this._resetState();
  }

  push(chunk) {
    if (!chunk || !chunk.length || !this.enabled) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._pending = this._pending.length ? Buffer.concat([this._pending, buf]) : buf;
    while (this._pending.length >= FRAME_BYTES) {
      const frame = Buffer.from(this._pending.subarray(0, FRAME_BYTES));
      this._pending = this._pending.subarray(FRAME_BYTES);
      this._process(frame);
      if (!this.enabled) {
        this._pending = Buffer.alloc(0);
        return;
      }
    }
  }

  _process(frame) {
    const level = rmsLevel(frame);
    if (!this._speaking) {
      if (level >= this.threshold) {
        this._speaking = true;
        this._frames = this._pre.concat([frame]);
        this._totalMs = this._preMs + FRAME_MS;
        this._speechMs = FRAME_MS;
        this._silenceMs = 0;
        this._pre = [];
        this._preMs = 0;
      } else {
        this._pre.push(frame);
        this._preMs += FRAME_MS;
        const maxFrames = Math.max(1, Math.ceil(this.prerollMs / FRAME_MS));
        while (this._pre.length > maxFrames) {
          this._pre.shift();
          this._preMs -= FRAME_MS;
        }
      }
      return;
    }
    this._frames.push(frame);
    this._totalMs += FRAME_MS;
    if (level >= this.threshold) {
      this._speechMs += FRAME_MS;
      this._silenceMs = 0;
    } else {
      this._silenceMs += FRAME_MS;
    }
    const silenceDone = this._silenceMs >= this.silenceMs;
    const tooLong = this._totalMs >= this.maxSpeechMs;
    if (!silenceDone && !tooLong) return;
    const frames = this._frames;
    const speechMs = this._speechMs;
    this._resetState();
    if (speechMs < this.minSpeechMs) return;
    const out = Buffer.concat(frames);
    try {
      this.onUtterance(out);
    } catch (e) { /* caller's handler handles its own errors */ }
  }
}

function hasBangla(text) {
  return /[\u0980-\u09FF]/.test(String(text || ''));
}

function pickVoice(text) {
  return hasBangla(text) ? 'bn-BD-NabanitaNeural' : 'en-IN-NeerjaNeural';
}

function sanitizeForSpeech(text) {
  let t = String(text || '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.replace(/https?:\/\/\S+/gi, ' ');
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, ' ');
  t = t.replace(/[*_#`~<>|]/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > 600) t = t.slice(0, 597).trim() + '...';
  return t;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

let EdgeTTSClass = null;
async function edgeTtsOnce(text, voice) {
  if (!EdgeTTSClass) {
    const mod = require('@andresaya/edge-tts');
    EdgeTTSClass = mod.EdgeTTS || (mod.default && mod.default.EdgeTTS) || mod.default;
  }
  if (typeof EdgeTTSClass !== 'function') throw new Error('Edge TTS module missing');
  const tts = new EdgeTTSClass({ timeout: 12000 });
  await tts.synthesize(text, voice, {
    outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
    rate: '-4%'
  });
  const mp3 = tts.toBuffer();
  if (!mp3 || mp3.length < 100) throw new Error('Edge TTS returned no audio');
  const { MPEGDecoder } = require('mpg123-decoder');
  const dec = new MPEGDecoder();
  await dec.ready;
  let out;
  try {
    out = dec.decode(mp3);
  } finally {
    try { dec.free(); } catch (e) { /* ignore */ }
  }
  if (!out || !out.channelData || !out.channelData.length || !out.channelData[0].length) {
    throw new Error('MP3 decode failed');
  }
  return floatToPcm16k(out.channelData, out.sampleRate || 24000, SAMPLE_RATE);
}

async function edgeTts(text, voice) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await edgeTtsOnce(text, voice);
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(500 + attempt * 700);
    }
  }
  throw lastErr;
}

const TTS_MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview'];

async function geminiTts(text, key, apiRoot, timeoutMs) {
  const root = apiRoot || 'https://generativelanguage.googleapis.com/v1beta/models';
  const isBn = hasBangla(text);
  const spoken = isBn ? 'স্পষ্ট ও স্বাভাবিক ভাবে বলো: ' + text : 'Say naturally: ' + text;
  let lastErr = '';
  for (const model of TTS_MODELS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
    try {
      const res = await fetch(root + '/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: spoken }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: isBn ? 'Kore' : 'Puck' } } }
          }
        })
      });
      const body = await res.text();
      if (res.status === 404) { lastErr = model + ': 404'; continue; }
      if (res.status !== 200) {
        let msg = 'HTTP ' + res.status;
        try { const j = JSON.parse(body); if (j && j.error && j.error.message) msg += ' ' + j.error.message.slice(0, 80); } catch (e) { /* ignore */ }
        lastErr = model + ': ' + msg;
        if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) break;
        continue;
      }
      let j;
      try { j = JSON.parse(body); } catch (e) { lastErr = model + ': bad json'; continue; }
      const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
      let b64 = '';
      let mime = '';
      for (const p of (Array.isArray(parts) ? parts : [])) {
        const d = p && (p.inlineData || p.inline_data);
        if (d && d.data) {
          b64 += d.data;
          if (!mime) mime = String(d.mimeType || d.mime_type || '');
        }
      }
      if (!b64) { lastErr = model + ': no audio part'; continue; }
      const raw = Buffer.from(b64, 'base64');
      const wav = decodeWavPcm16(raw);
      let pcm;
      if (wav) pcm = resampleInt16Mono(wav.pcm, wav.sampleRate, SAMPLE_RATE);
      else {
        const m = /rate=(\d+)/i.exec(mime);
        pcm = resampleInt16Mono(raw, m ? Number(m[1]) : 24000, SAMPLE_RATE);
      }
      if (pcm && pcm.length >= 320) return { pcm, model };
      lastErr = model + ': empty audio';
    } catch (e) {
      lastErr = model + ': ' + (e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e || 'fetch error'));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(lastErr || 'gemini tts failed');
}

async function synthesizeSpeech(text, opts) {
  const o = opts || {};
  const clean = sanitizeForSpeech(text);
  if (!clean) throw new Error('empty speech text');
  const voice = pickVoice(clean);
  let edgeErr = '';
  try {
    const raw = await edgeTts(clean, voice);
    const pcm = conditionSpeech(raw);
    if (pcm.length >= 320) return { ok: true, pcm, engine: 'edge', voice };
    edgeErr = 'empty pcm';
  } catch (e) {
    edgeErr = String(e && e.message || e || 'edge error');
  }
  if (o.geminiKey) {
    try {
      const g = await geminiTts(clean, o.geminiKey, o.apiRoot, o.timeoutMs);
      const pcm = conditionSpeech(g.pcm);
      if (pcm.length >= 320) return { ok: true, pcm, engine: 'gemini', voice: g.model };
    } catch (e) {
      throw new Error('edge: ' + edgeErr.slice(0, 80) + ' | gemini: ' + String(e && e.message || e).slice(0, 80));
    }
  }
  throw new Error('edge TTS: ' + edgeErr.slice(0, 120));
}

module.exports = {
  SAMPLE_RATE,
  FRAME_MS,
  FRAME_SAMPLES,
  FRAME_BYTES,
  pcmToWav,
  resampleInt16Mono,
  StreamingResampler,
  floatToPcm16k,
  conditionSpeech,
  decodeWavPcm16,
  rmsLevel,
  PcmVad,
  hasBangla,
  pickVoice,
  sanitizeForSpeech,
  edgeTts,
  geminiTts,
  synthesizeSpeech,
  TTS_MODELS
};
