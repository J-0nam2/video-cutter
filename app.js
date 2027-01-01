// 영상 자르기 · 소리 조절 (폰 브라우저 안에서 ffmpeg.wasm 으로 처리. 영상은 기기 밖으로 나가지 않는다)
import { FFmpeg } from './vendor/ffmpeg/index.js';

// 엔진 파일 받기 (진행률 표시). GitHub Pages 는 gzip 으로 압축해 보내서 Content-Length 가 압축된 크기라
// @ffmpeg/util 의 toBlobURL(진행률)은 "다운로드 실패"로 잘못 판단한다. 그래서 직접 받고, 전체 크기는 실제 파일 크기로 어림한다.
const WASM_SIZE = 32232419;
async function download(url, type, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`엔진 파일을 받지 못했습니다 (${res.status})`);
  const plain = !res.headers.get('content-encoding') && Number(res.headers.get('content-length'));
  const total = plain || WASM_SIZE;
  if (!res.body || !res.body.getReader) return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
  const reader = res.body.getReader(), chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    onProgress(Math.min(got, total), total);
  }
  return URL.createObjectURL(new Blob(chunks, { type }));
}

const $ = id => document.getElementById(id);
const v = $('v'), pv = $('pv'), ctx = pv.getContext('2d');
let cur = null, segs = [], pendIn = null, sel = -1, busy = false, results = [];

const fmt = s => { s = Math.max(0, s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = (s % 60).toFixed(1).padStart(4, '0'); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + x; };
// 파일 이름용 시간: 1:20 → 1.20, 1:20.5 → 1.20.5 (소수점이 0이면 뺌)
const fname = s => fmt(s).replace(/\.0$/, '').replace(/:/g, '.');
const parse = t => { t = String(t).trim(); if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN; return t.split(':').reduce((a, x) => a * 60 + Number(x), 0); };
const mode = () => document.querySelector('input[name=mode]:checked').value;
const quality = () => Number(document.querySelector('input[name=q]:checked').value);
const say = (t, cls) => { $('status').textContent = t || ''; $('status').className = cls || ''; };

// ---------- 처리 엔진 (처음 한 번 약 32MB 받고, 그다음부터는 기기에 저장된 것 사용) ----------
let ff = null, ffReady = null, logs = [];
function engine() {
  if (ffReady) return ffReady;
  ffReady = (async () => {
    $('engine').hidden = false;
    const base = new URL('./vendor/core/', location.href).href;
    const wasmURL = await download(base + 'ffmpeg-core.wasm', 'application/wasm', (received, t) => {
      $('engineBar').value = Math.min(100, received / t * 100);
      $('engineText').textContent = `처리 엔진 준비 중… ${(received / 1048576).toFixed(0)} / ${(t / 1048576).toFixed(0)}MB (처음 한 번만)`;
    });
    $('engineText').textContent = '처리 엔진 시작 중…';
    ff = new FFmpeg();
    ff.on('log', ({ message }) => { logs.push(message); if (logs.length > 400) logs.shift(); });
    await ff.load({ coreURL: base + 'ffmpeg-core.js', wasmURL });
    $('engine').hidden = true;
    return ff;
  })().catch(e => { ffReady = null; $('engineText').textContent = '처리 엔진을 불러오지 못했습니다: ' + e.message; throw e; });
  return ffReady;
}
// 고른 파일을 엔진 안에 "연결"만 한다 (통째로 복사하지 않아 큰 영상도 메모리를 덜 씀)
let mounted = false;
async function mountInput(file) {
  const f = await engine();
  if (mounted) { try { await f.unmount('/in'); } catch { } try { await f.deleteDir('/in'); } catch { } }
  try { await f.createDir('/in'); } catch { }
  await f.mount('WORKERFS', { files: [file] }, '/in');
  mounted = true;
  return '/in/' + file.name;
}
async function run(args, onProg) {
  const f = await engine();
  logs = [];
  const h = ({ progress }) => onProg && onProg(Math.max(0, Math.min(1, progress)));
  f.on('progress', h);
  try { return await f.exec(args); } finally { f.off('progress', h); }
}
// 영상 정보 (브라우저가 재생 못 하는 형식이어도 엔진으로 읽는다)
async function probe(inPath) {
  // 브라우저용 ffmpeg 는 실행 사이에 기록 수준이 남으므로 매번 info 로 지정 (파형 만들 때 error 로 바꿔 두기 때문)
  await run(['-hide_banner', '-loglevel', 'info', '-i', inPath]);
  const t = logs.join('\n');
  const d = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(t), vv = /Video: .*?(\d{2,5})x(\d{2,5})/.exec(t);
  const rot = /rotation of (-?\d+)|rotate\s*:\s*(-?\d+)/.exec(t);
  let w = vv ? +vv[1] : 0, h = vv ? +vv[2] : 0;
  if (rot && Math.abs(+(rot[1] || rot[2])) % 180 === 90) [w, h] = [h, w];
  return { duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0, w, h, audio: /Audio:/.test(t) };
}

// ---------- 영상 고르기 ----------
$('fileIn').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file || busy) return;
  say('영상을 여는 중…');
  try {
    if (cur?.url) URL.revokeObjectURL(cur.url);
    const url = URL.createObjectURL(file);
    cur = { file, url, name: file.name, duration: 0, w: 0, h: 0, audio: true, inPath: '' };
    segs = []; pendIn = null; sel = -1; results = []; renderResults(); W = null; $('bar').style.backgroundImage = '';
    v.src = url; v.hidden = false; $('drop').hidden = true;
    for (const b of ['play', 'back', 'fwd', 'inBtn', 'outBtn']) $(b).disabled = false;
    render();
    cur.inPath = await mountInput(file);
    Object.assign(cur, await probe(cur.inPath));
    $('fname').textContent = `${file.name} · ${fmt(cur.duration)} · ${cur.w}×${cur.h} · ${(file.size / 1048576).toFixed(0)}MB`;
    say(''); render();
    loadWave();
  } catch (err) { say('영상을 열지 못했습니다: ' + err.message, 'err'); }
});
v.addEventListener('error', () => { if (cur) say('이 브라우저에서는 미리보기가 안 되는 형식입니다. 내보내기는 됩니다 (시간은 직접 입력해 주세요).', 'err'); });

// ---------- 재생 조작 ----------
const D = () => v.duration && isFinite(v.duration) ? v.duration : (cur?.duration || 0);
const seek = t => { v.currentTime = Math.min(Math.max(0, t), D()); };
$('play').onclick = () => (v.paused ? v.play() : v.pause());
$('back').onclick = () => seek(v.currentTime - 1); $('fwd').onclick = () => seek(v.currentTime + 1);
v.addEventListener('play', () => { $('play').textContent = '⏸ 멈춤'; ensureAudio(); });
v.addEventListener('pause', () => $('play').textContent = '▶ 재생');
let stopAt = null;
v.addEventListener('timeupdate', () => { if (stopAt != null && v.currentTime >= stopAt) { v.pause(); stopAt = null; } });
// 타임라인: 누르거나 끌어서 이동
const barSeek = e => { if (!D()) return; const r = $('bar').getBoundingClientRect(); seek((e.clientX - r.left) / r.width * D()); };
$('bar').addEventListener('pointerdown', e => { $('bar').setPointerCapture(e.pointerId); barSeek(e); });
$('bar').addEventListener('pointermove', e => { if (e.buttons) barSeek(e); });

// ---------- 구간 ----------
function markIn() { pendIn = v.currentTime; render(); }
function markOut() {
  const t = v.currentTime, a = pendIn != null ? pendIn : (segs.length ? segs[segs.length - 1][1] : 0);
  if (t - a < 0.2) { say('끝 지점은 시작 지점보다 뒤여야 합니다. 시작 지점을 먼저 찍어 주세요.', 'err'); return; }
  segs.push([+a.toFixed(2), +t.toFixed(2)]); pendIn = null; sel = segs.length - 1; say(''); render();
}
$('inBtn').onclick = markIn; $('outBtn').onclick = markOut;
function render() {
  const bar = $('bar'); bar.replaceChildren();
  const d = D();
  if (d) {
    segs.forEach(([a, b]) => { const e = document.createElement('div'); e.className = 's'; e.style.left = a / d * 100 + '%'; e.style.width = (b - a) / d * 100 + '%'; bar.append(e); });
    if (pendIn != null) { const p = document.createElement('div'); p.className = 'pend'; p.style.left = pendIn / d * 100 + '%'; bar.append(p); }
    const h = document.createElement('div'); h.className = 'head'; h.id = 'head'; h.style.left = v.currentTime / d * 100 + '%'; bar.append(h);
  }
  const ul = $('segs'); ul.replaceChildren();
  segs.forEach((s, i) => {
    const li = document.createElement('li'); if (i === sel) li.className = 'on';
    const ia = document.createElement('input'), ib = document.createElement('input');
    for (const x of [ia, ib]) x.inputMode = 'decimal';
    ia.value = fmt(s[0]); ib.value = fmt(s[1]);
    const fix = (k, inp) => () => { const t = parse(inp.value); if (isNaN(t)) { inp.value = fmt(s[k]); return; } s[k] = t; say(s[1] <= s[0] ? `구간 ${i + 1}: 끝이 시작보다 앞입니다` : '', s[1] <= s[0] ? 'err' : ''); render(); };
    ia.onchange = fix(0, ia); ib.onchange = fix(1, ib);
    const L = s[1] - s[0], len = document.createElement('span');
    len.className = 'len' + (L > 60 && mode() !== 'n' ? ' warn' : ''); len.textContent = L.toFixed(1) + '초';
    const pl = document.createElement('button'); pl.textContent = '▶';
    pl.onclick = () => { sel = i; seek(s[0]); stopAt = s[1]; v.play(); render(); };
    const del = document.createElement('button'); del.textContent = '✕';
    del.onclick = () => { segs.splice(i, 1); sel = -1; render(); };
    const no = document.createElement('b'); no.textContent = i + 1;
    li.append(no, ia, document.createTextNode('~'), ib, len, pl, del); ul.append(li);
  });
  $('segCount').textContent = segs.length ? `(${segs.length}개 · 합계 ${segs.reduce((t, s) => t + s[1] - s[0], 0).toFixed(1)}초)` : '';
  $('segHint').hidden = segs.length > 0;
  $('cutBtn').disabled = !cur || !cur.inPath || busy;
  $('cutBtn').textContent = segs.length ? `✂️ 내보내기 (구간 ${segs.length}개)` : '🔊 전체 영상 내보내기';
  $('inBtn').textContent = pendIn != null ? `[ 시작 ${fmt(pendIn)}` : '[ 시작 지점';
  $('qualRow').style.opacity = mode() === 'n' ? .4 : 1;
}
document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', () => { render(); paint(); }));

// ---------- 미리보기 (쇼츠 화면) ----------
function paint() {
  if (cur && v.readyState >= 2) {
    $('time').textContent = `${fmt(v.currentTime)} / ${fmt(D())}`;
    const head = $('head'); if (head && D()) head.style.left = v.currentTime / D() * 100 + '%';
    const Wd = pv.width, H = pv.height, vw = v.videoWidth, vh = v.videoHeight, m = mode();
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, Wd, H); ctx.filter = 'none';
    const fit = s => ctx.drawImage(v, (Wd - vw * s) / 2, (H - vh * s) / 2, vw * s, vh * s);
    const cover = Math.max(Wd / vw, H / vh), contain = Math.min(Wd / vw, H / vh);
    if (m === 'n') fit(contain);
    else if (m === 'b') { ctx.filter = 'blur(10px)'; fit(cover); ctx.filter = 'none'; fit(contain); }
    else fit(cover);
  } else if (cur) $('time').textContent = `${fmt(v.currentTime || 0)} / ${fmt(D())}`;
}

// ---------- 소리: 미리듣기(볼륨·잡음 제거) · 크기 막대 ----------
let actx = null, gainNode = null, analyser = null, abuf = null, gateNode = null;
const GATE_SRC = `class G extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'th', defaultValue: 0 }, { name: 'on', defaultValue: 0 }]; }
  constructor() { super(); this.g = 1; this.hold = 0; }
  process(ins, outs, p) {
    const i = ins[0], o = outs[0]; if (!i || !i.length) return true;
    const on = p.on[0] > 0.5, th = p.th[0]; let pk = 0;
    for (const ch of i) for (let k = 0; k < ch.length; k++) { const a = Math.abs(ch[k]); if (a > pk) pk = a; }
    if (!on || pk >= th) this.hold = Math.round(sampleRate * 0.25 / 128); else if (this.hold > 0) this.hold--;
    const target = (!on || this.hold > 0) ? 1 : 0; let g = this.g;
    for (let c = 0; c < o.length; c++) { const inp = i[c] || i[0], out = o[c]; g = this.g;
      for (let k = 0; k < out.length; k++) { g += (target - g) * (target > g ? 0.3 : 0.005); out[k] = inp[k] * g; } }
    this.g = g; return true;
  }
}
registerProcessor('gate', G);`;
function ensureAudio() {
  if (actx) { if (actx.state === 'suspended') actx.resume(); return; }
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const src = actx.createMediaElementSource(v);
    gainNode = actx.createGain(); analyser = actx.createAnalyser(); analyser.fftSize = 2048; abuf = new Float32Array(analyser.fftSize);
    src.connect(gainNode).connect(analyser).connect(actx.destination);
    applyAudio();
    actx.audioWorklet?.addModule(URL.createObjectURL(new Blob([GATE_SRC], { type: 'application/javascript' }))).then(() => {
      gateNode = new AudioWorkletNode(actx, 'gate', { outputChannelCount: [2] });
      src.disconnect(); src.connect(gateNode).connect(gainNode); applyAudio();
    }).catch(() => { });
  } catch { }
}
const audioOpts = () => ({ gain: $('vol').value / 100, normalize: $('norm').checked, mute: $('mute').checked, gate: $('gate').checked, gateDb: +$('gateDb').value, fadeIn: +$('fadeIn').value || 0, fadeOut: +$('fadeOut').value || 0 });
function applyAudio() {
  const o = audioOpts();
  $('volVal').textContent = o.normalize ? '자동' : `${$('vol').value}%`;
  $('vol').disabled = o.normalize || o.mute; $('volRow').style.opacity = o.normalize || o.mute ? .4 : 1;
  $('gateVal').textContent = `${o.gateDb} dB`; $('gateDb').disabled = !o.gate || o.mute; $('gateRow').style.opacity = o.gate && !o.mute ? 1 : .4;
  if (gainNode) gainNode.gain.value = o.mute ? 0 : o.normalize ? 1 : o.gain;
  if (gateNode) { gateNode.parameters.get('on').value = o.gate ? 1 : 0; gateNode.parameters.get('th').value = Math.pow(10, o.gateDb / 20); }
  $('audioHint').textContent = o.mute ? '내보낸 영상에 소리가 없습니다.'
    : o.gate ? `타임라인의 빨간 선(${o.gateDb} dB)보다 작은 소리는 지워집니다.`
    : o.normalize ? '자동 맞춤은 내보낼 때 적용됩니다 (미리듣기는 원래 크기).'
    : o.gain > 1 ? '키운 소리가 찢어지지 않게 내보낼 때 최고치를 눌러 줍니다.' : '';
  drawWave();
}
for (const id of ['vol', 'norm', 'mute', 'gate', 'gateDb', 'fadeIn', 'fadeOut']) $(id).addEventListener('input', applyAudio);
$('volReset').onclick = () => { $('vol').value = 100; applyAudio(); };
let peakHold = -90;
function meter() {
  if (!analyser || v.paused) { if (analyser) $('meterFill').style.width = '0%'; return; }
  analyser.getFloatTimeDomainData(abuf);
  let peak = 0, sum = 0; for (const x of abuf) { const a = Math.abs(x); if (a > peak) peak = a; sum += x * x; }
  const db = 20 * Math.log10(Math.sqrt(sum / abuf.length) || 1e-6), pdb = 20 * Math.log10(peak || 1e-6);
  $('meterFill').style.width = Math.max(0, Math.min(100, (db + 60) / 60 * 100)) + '%';
  peakHold = Math.max(pdb, peakHold - 0.5);
  $('meterText').textContent = db < -59 ? '무음' : `${db.toFixed(0)} dB`;
  $('meterText').style.color = peakHold > -0.5 ? 'var(--bad)' : '';
}
const loop = () => { paint(); meter(); requestAnimationFrame(loop); };
requestAnimationFrame(loop);
for (const ev of ['loadeddata', 'seeked', 'timeupdate', 'pause']) v.addEventListener(ev, () => { paint(); if (ev === 'loadeddata') render(); });

// ---------- 파형 (소리 크기: 0.05초마다 최고값) ----------
let W = null;
async function loadWave() {
  if (!cur.audio) { W = null; return; }
  try {
    await run(['-hide_banner', '-loglevel', 'error', '-i', cur.inPath, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '/wave.pcm']);
    const data = await ff.readFile('/wave.pcm'); await ff.deleteFile('/wave.pcm');
    const s = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2)), per = 400, db = [];
    for (let i = 0; i < s.length; i += per) { let p = 0; for (let k = i; k < i + per && k < s.length; k++) { const a = Math.abs(s[k]); if (a > p) p = a; } db.push(p ? Math.max(-90, 20 * Math.log10(p / 32768)) : -90); }
    W = { step: 0.05, db }; drawWave();
  } catch { }
}
function drawWave() {
  if (!W) return;
  const c = document.createElement('canvas'), Wd = 1200, H = 56; c.width = Wd; c.height = H;
  const g = c.getContext('2d'), n = W.db.length, gate = $('gate').checked && !$('mute').checked, gdb = +$('gateDb').value;
  for (let x = 0; x < Wd; x++) {
    const i0 = Math.floor(x / Wd * n), i1 = Math.max(i0 + 1, Math.floor((x + 1) / Wd * n));
    let m = -90; for (let i = i0; i < i1 && i < n; i++) m = Math.max(m, W.db[i]);
    const h = Math.max(1, (m + 60) / 60 * (H - 8));
    g.fillStyle = gate && m < gdb ? 'rgba(90,95,105,.35)' : 'rgba(245,185,65,.8)';
    g.fillRect(x, (H - h) / 2, 1, h);
  }
  if (gate) { const gh = Math.max(1, (gdb + 60) / 60 * (H - 8)); g.fillStyle = 'rgba(239,107,107,.95)'; g.fillRect(0, Math.round((H - gh) / 2), Wd, 2); g.fillRect(0, Math.round((H + gh) / 2) - 2, Wd, 2); }
  $('bar').style.backgroundImage = `url(${c.toDataURL()})`;
}

// ---------- 내보내기 ----------
function videoArgs(m, q) {
  const W2 = q === 1080 ? 1080 : 720, H2 = q === 1080 ? 1920 : 1280;
  if (m === 'c') return ['-vf', `scale=${W2}:${H2}:force_original_aspect_ratio=increase,crop=${W2}:${H2},setsar=1`];
  if (m === 'b') return ['-filter_complex', `[0:v]split=2[a][b];[a]scale=${W2 / 4}:${H2 / 4}:force_original_aspect_ratio=increase,crop=${W2 / 4}:${H2 / 4},boxblur=8:3,scale=${W2}:${H2}[bg];[b]scale=${W2}:${H2}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`, '-map', '[v]', '-map', '0:a?'];
  return [];
}
function audioArgs(a, len) {
  if (!cur.audio || a.mute) return ['-an'];
  const f = [];
  if (a.gate) f.push(`agate=mode=downward:threshold=${Math.pow(10, a.gateDb / 20).toFixed(6)}:ratio=9000:range=0.0001:attack=5:release=250:detection=peak`);
  if (a.normalize) f.push('loudnorm=I=-14:TP=-1.5:LRA=11');
  else if (Math.abs(a.gain - 1) > 0.001) f.push(`volume=${a.gain.toFixed(3)}`);
  const fi = Math.min(a.fadeIn, len / 2), fo = Math.min(a.fadeOut, len / 2);
  if (fi > 0) f.push(`afade=t=in:st=0:d=${fi.toFixed(2)}`);
  if (fo > 0) f.push(`afade=t=out:st=${Math.max(0, len - fo).toFixed(2)}:d=${fo.toFixed(2)}`);
  if (a.normalize) f.push('alimiter=limit=0.89'); else if (a.gain > 1.001) f.push('alimiter=limit=0.95');
  return [...(f.length ? ['-af', f.join(',')] : []), '-c:a', 'aac', '-b:a', '160k', '-ar', '48000'];
}
const audioChanged = a => a.mute || a.gate || a.normalize || Math.abs(a.gain - 1) > 0.001 || a.fadeIn > 0 || a.fadeOut > 0;
const audioTag = a => a.mute ? '_무음' : (a.gate ? '_잡음제거' : '') + (a.normalize ? '_소리맞춤' : Math.abs(a.gain - 1) > 0.001 ? `_소리${Math.round(a.gain * 100)}` : '');
let cancelled = false;
$('cutBtn').onclick = async () => {
  if (!cur?.inPath || busy) return;
  const bad = segs.findIndex(s => s[1] <= s[0]); if (bad >= 0) { say(`구간 ${bad + 1}: 끝이 시작보다 앞입니다`, 'err'); return; }
  const list = segs.length ? segs.map(s => [...s]) : [[0, cur.duration]];
  const m = mode(), q = quality(), a = audioOpts(), base = cur.name.replace(/\.[^.]+$/, '');
  const copy = m === 'n' && !audioChanged(a);             // 화면·소리를 안 바꾸면 다시 만들지 않고 그대로 잘라 거의 바로 끝남
  busy = true; cancelled = false; render(); say('');
  $('prog').hidden = false; $('pbar').value = 0;
  const started = Date.now();
  try {
    for (const [i, [s, e]] of list.entries()) {
      const whole = s <= 0.01 && e >= cur.duration - 0.05, len = e - s;
      const name = `${base}_${whole ? '전체' : `${String(i + 1).padStart(2, '0')}_${fname(s)}-${fname(e)}`}${m === 'n' ? '' : '_세로'}${audioTag(a)}.mp4`;
      const out = `/out${i}.mp4`;
      const args = ['-hide_banner', '-loglevel', 'info', '-y', '-ss', String(s), '-to', String(e), '-i', cur.inPath];   // info: 진행률 표시에 필요
      if (copy) args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
      else args.push(...videoArgs(m, q), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', q === 1080 ? '22' : '23', '-pix_fmt', 'yuv420p', ...audioArgs(a, len));
      args.push('-movflags', '+faststart', out);
      const code = await run(args, p => {
        $('pbar').value = (i + p) / list.length * 100;
        const el = (Date.now() - started) / 1000, done = (i + p) / list.length;
        $('ptext').textContent = `${i + 1}/${list.length}번째 ${Math.round(p * 100)}%` + (done > 0.05 ? ` · 남은 시간 약 ${Math.max(1, Math.round(el / done - el))}초` : ' · 처리 중…');
      });
      if (cancelled) throw new Error('멈췄습니다');
      if (code !== 0) throw new Error(logs.slice(-3).join(' / ') || '처리 실패');
      const data = await ff.readFile(out); await ff.deleteFile(out);
      results.push({ name, blob: new Blob([data.buffer], { type: 'video/mp4' }) });
      renderResults();
    }
    say(`✅ ${list.length}개 완료 (${Math.round((Date.now() - started) / 1000)}초). 아래에서 저장하세요.`, 'ok');
  } catch (err) {
    say(cancelled ? '멈췄습니다.' : '❌ ' + (/memory|OOM|abort/i.test(err.message) ? '폰 메모리가 모자랍니다. 구간을 짧게 하거나 720p로 해 보세요.' : err.message), 'err');
  } finally { busy = false; $('prog').hidden = true; render(); }
};
$('cancelBtn').onclick = async () => {
  if (!busy) return;
  cancelled = true;
  try { ff.terminate(); } catch { }
  ff = null; ffReady = null; mounted = false;
  say('멈추는 중…');
  if (cur?.file) { try { cur.inPath = await mountInput(cur.file); } catch { } }
};
function renderResults() {
  const box = $('results'); box.replaceChildren();
  for (const r of results) {
    const d = document.createElement('div'); d.className = 'res';
    const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = `${r.name} · ${(r.blob.size / 1048576).toFixed(1)}MB`;
    const btns = document.createElement('div'); btns.className = 'btns';
    const file = new File([r.blob], r.name, { type: 'video/mp4' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      const sh = document.createElement('button'); sh.className = 'pri'; sh.textContent = '📤 저장·공유';
      sh.onclick = () => navigator.share({ files: [file], title: r.name }).catch(() => { });
      btns.append(sh);
    }
    const a = document.createElement('a'); a.className = 'btnlike'; a.textContent = '⬇ 내려받기';
    a.href = URL.createObjectURL(r.blob); a.download = r.name;
    const pvw = document.createElement('button'); pvw.textContent = '▶ 보기';
    pvw.onclick = () => { const w = window.open(a.href, '_blank'); if (!w) location.href = a.href; };
    btns.append(a, pvw);
    d.append(nm, btns); box.append(d);
  }
}

render(); applyAudio();
// 자동 시험용 (화면 조작 없이 구간·결과를 다룰 수 있게)
window.vc = { ready: () => engine().then(() => true, e => "실패: " + e.message), logs: () => logs.slice(), cur: () => cur && { duration: cur.duration, w: cur.w, h: cur.h }, setSegs: s => { segs = s; sel = -1; render(); }, clearResults: () => { results = []; renderResults(); }, results: () => results };
// 앱 설치(홈 화면에 추가)와 오프라인 사용
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => { });
// 처리 엔진은 미리 받아 둔다 (영상을 고르기 전에 준비되게)
engine().catch(() => { });
