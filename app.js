// 영상 자르기 · 소리 조절 (폰 브라우저 안에서 ffmpeg.wasm 으로 처리. 영상은 기기 밖으로 나가지 않는다)
import { FFmpeg } from './vendor/ffmpeg/index.js';

const $ = id => document.getElementById(id);
const v = $('v'), pv = $('pv'), ctx = pv.getContext('2d');
let cur = null, segs = [], noise = [], pendIn = null, sel = -1, busy = false, results = [];
const LONG = 300;                    // 5분이 넘으면 "긴 영상": 파형은 버튼으로, 전체 내보내기는 막음

const fmt = s => { s = Math.max(0, s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = (s % 60).toFixed(1).padStart(4, '0'); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + x; };
// 파일 이름용 시간: 1:20 → 1.20, 1:20.5 → 1.20.5 (소수점이 0이면 뺌)
const fname = s => fmt(s).replace(/\.0$/, '').replace(/:/g, '.');
const parse = t => { t = String(t).trim(); if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN; return t.split(':').reduce((a, x) => a * 60 + Number(x), 0); };
const mode = () => document.querySelector('input[name=mode]:checked').value;
const quality = () => Number(document.querySelector('input[name=q]:checked').value);
const target = () => document.querySelector('input[name=tgt]:checked').value;   // cut | nz
const say = (t, cls) => { $('status').textContent = t || ''; $('status').className = cls || ''; };

// ---------- 처리 엔진 (처음 한 번 약 32MB 받고, 그다음부터는 기기에 저장된 것 사용) ----------
// GitHub Pages 는 gzip 으로 압축해 보내서 Content-Length 가 압축된 크기라 @ffmpeg/util 의 toBlobURL(진행률)은
// "다운로드 실패"로 잘못 판단한다. 그래서 직접 받고, 전체 크기는 실제 파일 크기로 어림한다.
const WASM_SIZE = 32232419;
async function download(url, type, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`엔진 파일을 받지 못했습니다 (${res.status})`);
  const plain = !res.headers.get('content-encoding') && Number(res.headers.get('content-length'));
  const total = plain || WASM_SIZE;
  if (!res.body || !res.body.getReader) return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
  const reader = res.body.getReader(), chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onProgress(Math.min(got, total), total); }
  return URL.createObjectURL(new Blob(chunks, { type }));
}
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
// 고른 파일을 엔진 안에 "연결"만 한다 (통째로 복사하지 않아 수 GB 영상도 메모리를 거의 쓰지 않음)
let mounted = false;
async function mountInput(file) {
  const f = await engine();
  if (mounted) { try { await f.unmount('/in'); } catch { } try { await f.deleteDir('/in'); } catch { } }
  try { await f.createDir('/in'); } catch { }
  await f.mount('WORKERFS', { files: [file] }, '/in');
  mounted = true;
  return '/in/' + file.name;
}
// 엔진 실행. 브라우저용 ffmpeg 는 실행 사이에 설정(기록 수준)이 남으므로 늘 -loglevel 을 명시한다 (info 라야 진행률이 나옴)
async function run(args, onProg) {
  const f = await engine();
  logs = [];
  const h = ({ progress }) => onProg && onProg(Math.max(0, Math.min(1, progress)));
  f.on('progress', h);
  try { return await f.exec(args); } finally { f.off('progress', h); }
}
// 엔진을 강제로 멈추고 다시 준비 (멈추기 버튼, 긴 파형 분석 중 내보내기)
async function resetEngine() {
  try { ff?.terminate(); } catch { }
  ff = null; ffReady = null; mounted = false;
  if (cur?.file) cur.inPath = await mountInput(cur.file);
}
async function probe(inPath) {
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
  if (!file) return;
  if (busy) { say('내보내는 중에는 다른 영상을 열 수 없습니다. 끝나거나 멈춘 뒤에 열어 주세요.', 'err'); return; }
  say('영상을 여는 중…');
  try {
    if (waving) await resetEngine().catch(() => { });
    if (cur?.url) URL.revokeObjectURL(cur.url);
    const url = URL.createObjectURL(file);
    cur = { file, url, name: file.name, duration: 0, w: 0, h: 0, audio: true, inPath: '' };
    segs = []; noise = []; pendIn = null; sel = -1; results = []; renderResults(); W = null; view.len = 0; setZoom(0);
    v.src = url; v.hidden = false; $('drop').hidden = true;
    for (const b of ['play', 'back', 'fwd', 'inBtn', 'outBtn']) $(b).disabled = false;
    render();
    cur.inPath = await mountInput(file);
    Object.assign(cur, await probe(cur.inPath));
    $('fname').textContent = `${file.name} · ${fmt(cur.duration)} · ${cur.w}×${cur.h} · ${(file.size / 1048576).toFixed(0)}MB`;
    say(cur.duration > LONG ? `긴 영상(${fmt(cur.duration)})입니다. 타임라인 확대(5분·1분·10초)로 정확한 지점을 찍으세요.` : ''); render();
    if (cur.audio && cur.duration <= LONG) loadWave(); else $('waveBtn').hidden = !cur.audio;
  } catch (err) { say('영상을 열지 못했습니다: ' + err.message, 'err'); }
});
v.addEventListener('error', () => { if (cur) say('이 브라우저에서는 미리보기가 안 되는 형식입니다. 내보내기는 됩니다 (시간은 직접 입력해 주세요).', 'err'); });

// ---------- 재생·이동 ----------
const D = () => v.duration && isFinite(v.duration) ? v.duration : (cur?.duration || 0);
const seek = t => { v.currentTime = Math.min(Math.max(0, t), D()); followView(); };
let step = 1;
$('play').onclick = () => (v.paused ? v.play() : v.pause());
$('back').onclick = () => seek(v.currentTime - step); $('fwd').onclick = () => seek(v.currentTime + step);
document.querySelectorAll('#stepChips button').forEach(b => b.onclick = () => {
  step = +b.dataset.s; document.querySelectorAll('#stepChips button').forEach(x => x.classList.toggle('on', x === b));
  const lab = step < 1 ? '0.1초' : step < 60 ? `${step}초` : '1분';
  $('back').textContent = `⏪ ${lab}`; $('fwd').textContent = `${lab} ⏩`;
});
v.addEventListener('play', () => { $('play').textContent = '⏸ 멈춤'; ensureAudio(); });
v.addEventListener('pause', () => $('play').textContent = '▶ 재생');
let stopAt = null;
v.addEventListener('timeupdate', () => { if (stopAt != null && v.currentTime >= stopAt) { v.pause(); stopAt = null; } followView(); });
// 시간 눌러서 직접 입력
$('time').onclick = () => {
  if (!cur) return;
  const t = prompt('이동할 시간 (예: 25:00, 1:02:30, 90)', fmt(v.currentTime));
  if (t == null) return;
  const s = parse(t); if (isNaN(s)) { say('시간 형식이 이상합니다 (예: 25:00)', 'err'); return; }
  seek(s);
};

// ---------- 타임라인 확대 (전체 / 5분 / 1분 / 10초) ----------
const view = { start: 0, len: 0 };              // len 0 = 전체
const vLen = () => (view.len && view.len < D() ? view.len : D());
const vStart = () => (view.len && view.len < D() ? view.start : 0);
function setZoom(len) {
  view.len = len;
  document.querySelectorAll('#zoomChips button[data-z]').forEach(b => b.classList.toggle('on', +b.dataset.z === len));
  view.start = Math.max(0, Math.min((v.currentTime || 0) - vLen() / 2, D() - vLen()));
  render(); drawWave();
}
document.querySelectorAll('#zoomChips button[data-z]').forEach(b => b.onclick = () => setZoom(+b.dataset.z));
// 재생 위치가 보이는 범위를 벗어나면 따라간다
function followView() {
  if (!view.len || view.len >= D()) return;
  const t = v.currentTime, L = vLen();
  if (t < view.start || t > view.start + L) { view.start = Math.max(0, Math.min(t - L * 0.1, D() - L)); render(); drawWave(); }
}
const toPct = t => (t - vStart()) / vLen() * 100;
const barSeek = e => { if (!D()) return; const r = $('bar').getBoundingClientRect(); v.currentTime = Math.min(Math.max(0, vStart() + (e.clientX - r.left) / r.width * vLen()), D()); };
$('bar').addEventListener('pointerdown', e => { $('bar').setPointerCapture(e.pointerId); barSeek(e); });
$('bar').addEventListener('pointermove', e => { if (e.buttons) barSeek(e); });

// ---------- 구간 찍기 (자를 구간 / 잡음 제거 구간) ----------
document.querySelectorAll('input[name=tgt]').forEach(r => r.addEventListener('change', () => { pendIn = null; $('target').classList.toggle('nz', target() === 'nz'); render(); }));
function markIn() { pendIn = v.currentTime; render(); }
function markOut() {
  const list = target() === 'nz' ? noise : segs;
  const t = v.currentTime, a = pendIn != null ? pendIn : (list.length ? list[list.length - 1][1] : 0);
  if (t - a < 0.2) { say('끝 지점은 시작 지점보다 뒤여야 합니다. 시작 지점을 먼저 찍어 주세요.', 'err'); return; }
  list.push([+a.toFixed(2), +t.toFixed(2)]); list.sort((x, y) => x[0] - y[0]); pendIn = null;
  if (list === segs) sel = segs.findIndex(s => s[1] === +t.toFixed(2));
  else if (!$('gate').checked) { $('gate').checked = true; applyAudio(); }        // 잡음 제거 구간을 찍으면 잡음 제거를 켠다
  say(''); render();
}
$('inBtn').onclick = markIn; $('outBtn').onclick = markOut;
// 구간 목록 한 줄 (자를 구간·잡음 제거 구간 공용)
function rangeRow(list, i, isCut) {
  const s = list[i], li = document.createElement('li'); if (isCut && i === sel) li.className = 'on';
  const ia = document.createElement('input'), ib = document.createElement('input');
  for (const x of [ia, ib]) x.inputMode = 'decimal';
  ia.value = fmt(s[0]); ib.value = fmt(s[1]);
  const fix = (k, inp) => () => { const t = parse(inp.value); if (isNaN(t)) { inp.value = fmt(s[k]); return; } s[k] = t; say(s[1] <= s[0] ? `구간 ${i + 1}: 끝이 시작보다 앞입니다` : '', s[1] <= s[0] ? 'err' : ''); render(); };
  ia.onchange = fix(0, ia); ib.onchange = fix(1, ib);
  const L = s[1] - s[0], len = document.createElement('span');
  len.className = 'len' + (isCut && L > 60 && mode() !== 'n' ? ' warn' : ''); len.textContent = L >= 60 ? fmt(L) : L.toFixed(1) + '초';
  const pl = document.createElement('button'); pl.textContent = '▶';
  pl.onclick = () => { if (isCut) sel = i; seek(s[0]); stopAt = s[1]; v.play(); render(); };
  const del = document.createElement('button'); del.textContent = '✕';
  del.onclick = () => { list.splice(i, 1); if (isCut) sel = -1; render(); if (!isCut) applyAudio(); };
  const no = document.createElement('b'); no.textContent = isCut ? i + 1 : '🔇';
  li.append(no, ia, document.createTextNode('~'), ib, len, pl, del);
  return li;
}
function render() {
  const bar = $('bar'); bar.replaceChildren();
  if (D()) {
    const band = (a, b, cls) => { if (b < vStart() || a > vStart() + vLen()) return; const e = document.createElement('div'); e.className = cls; const l = Math.max(0, toPct(a)), r = Math.min(100, toPct(b)); e.style.left = l + '%'; e.style.width = Math.max(0.3, r - l) + '%'; bar.append(e); };
    segs.forEach(([a, b]) => band(a, b, 's'));
    noise.forEach(([a, b]) => band(a, b, 'nz'));
    if (pendIn != null && pendIn >= vStart() && pendIn <= vStart() + vLen()) { const p = document.createElement('div'); p.className = target() === 'nz' ? 'nzpend' : 'pend'; p.style.left = toPct(pendIn) + '%'; bar.append(p); }
    const h = document.createElement('div'); h.className = 'head'; h.id = 'head'; h.style.left = toPct(v.currentTime) + '%'; bar.append(h);
  }
  $('segs').replaceChildren(...segs.map((_, i) => rangeRow(segs, i, true)));
  $('nzList').replaceChildren(...noise.map((_, i) => rangeRow(noise, i, false)));
  $('segCount').textContent = segs.length ? `(${segs.length}개 · 합계 ${fmt(segs.reduce((t, s) => t + s[1] - s[0], 0))})` : '';
  $('segHint').hidden = segs.length > 0;
  $('cutBtn').disabled = !cur || !cur.inPath || busy;
  $('cutBtn').textContent = segs.length ? `✂️ 내보내기 (구간 ${segs.length}개)` : '🔊 전체 영상 내보내기';
  const tn = target() === 'nz';
  $('inBtn').textContent = pendIn != null ? `[ ${tn ? '잡음 ' : ''}시작 ${fmt(pendIn)}` : (tn ? '[ 잡음 제거 시작' : '[ 시작 지점');
  $('outBtn').textContent = tn ? '잡음 제거 끝 ] → 추가' : '끝 지점 ] → 추가';
  $('qualRow').style.opacity = mode() === 'n' ? .4 : 1;
  $('nzHint').innerHTML = noise.length ? `아래 <b>${noise.length}개 구간에서만</b> 작은 소리를 지웁니다 (기준은 위 슬라이더).` : '잡음 제거 구간이 없으면 영상 전체에 적용합니다. 특정 부분만 하려면 위에서 <b>🔇 잡음 제거 구간</b>을 고르고 시작·끝을 찍으세요.';
}
document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', () => { render(); paint(); }));

// ---------- 미리보기 (쇼츠 화면) ----------
function paint() {
  if (cur && v.readyState >= 2) {
    $('time').textContent = `${fmt(v.currentTime)} / ${fmt(D())}`;
    const head = $('head'); if (head && D()) head.style.left = toPct(v.currentTime) + '%';
    const Wd = pv.width, H = pv.height, vw = v.videoWidth, vh = v.videoHeight, m = mode();
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, Wd, H); ctx.filter = 'none';
    const fit = s => ctx.drawImage(v, (Wd - vw * s) / 2, (H - vh * s) / 2, vw * s, vh * s);
    const cover = Math.max(Wd / vw, H / vh), contain = Math.min(Wd / vw, H / vh);
    if (m === 'n') fit(contain); else if (m === 'b') { ctx.filter = 'blur(10px)'; fit(cover); ctx.filter = 'none'; fit(contain); } else fit(cover);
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
const inNoise = t => !noise.length || noise.some(([a, b]) => t >= a && t <= b);
function applyAudio() {
  const o = audioOpts();
  $('volVal').textContent = o.normalize ? '자동' : `${$('vol').value}%`;
  $('vol').disabled = o.normalize || o.mute; $('volRow').style.opacity = o.normalize || o.mute ? .4 : 1;
  $('gateVal').textContent = `${o.gateDb} dB`; $('gateDb').disabled = !o.gate || o.mute; $('gateRow').style.opacity = o.gate && !o.mute ? 1 : .4;
  $('nzBox').style.opacity = o.gate && !o.mute ? 1 : .5;
  if (gainNode) gainNode.gain.value = o.mute ? 0 : o.normalize ? 1 : o.gain;
  if (gateNode) gateNode.parameters.get('th').value = Math.pow(10, o.gateDb / 20);
  updateGate();
  $('audioHint').textContent = o.mute ? '내보낸 영상에 소리가 없습니다.'
    : o.gate ? `${noise.length ? '보라 띠 구간에서 ' : ''}빨간 선(${o.gateDb} dB)보다 작은 소리는 지워집니다.`
    : o.normalize ? '자동 맞춤은 내보낼 때 적용됩니다 (미리듣기는 원래 크기).'
    : o.gain > 1 ? '키운 소리가 찢어지지 않게 내보낼 때 최고치를 눌러 줍니다.' : '';
  drawWave();
}
// 미리듣기 잡음 제거: 켜져 있고, 잡음 제거 구간이 없거나 지금 위치가 구간 안일 때만
function updateGate() { if (gateNode) gateNode.parameters.get('on').value = $('gate').checked && inNoise(v.currentTime) ? 1 : 0; }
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
const loop = () => { paint(); meter(); updateGate(); requestAnimationFrame(loop); };
requestAnimationFrame(loop);
for (const ev of ['loadeddata', 'seeked', 'timeupdate', 'pause']) v.addEventListener(ev, () => { paint(); if (ev === 'loadeddata') render(); });

// ---------- 파형 (소리 크기: 0.05초마다 최고값). 5분 넘는 영상은 버튼으로 (파일 전체를 읽어야 해서 오래 걸림) ----------
let W = null, waving = false;
async function loadWave() {
  if (!cur?.audio || waving) return;
  waving = true; $('waveBtn').hidden = false; $('waveBtn').disabled = true;
  const label = t => { $('waveBtn').textContent = t; };
  try {
    label('🔊 소리 분석 중…');
    await run(['-hide_banner', '-loglevel', 'info', '-i', cur.inPath, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '/wave.pcm'], p => label(`🔊 소리 분석 중 ${Math.round(p * 100)}%`));
    const data = await ff.readFile('/wave.pcm'); await ff.deleteFile('/wave.pcm');
    const s = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2)), per = 400, db = [];
    for (let i = 0; i < s.length; i += per) { let pk = 0; for (let k = i; k < i + per && k < s.length; k++) { const a = Math.abs(s[k]); if (a > pk) pk = a; } db.push(pk ? Math.max(-90, 20 * Math.log10(pk / 32768)) : -90); }
    W = { step: 0.05, db }; $('waveBtn').hidden = true; drawWave();
  } catch { label('🔊 파형 만들기'); }
  finally { waving = false; $('waveBtn').disabled = false; }
}
$('waveBtn').onclick = () => loadWave();
function drawWave() {
  if (!W || !D()) { if (!W) $('bar').style.backgroundImage = ''; return; }
  const c = document.createElement('canvas'), Wd = 1200, H = 56; c.width = Wd; c.height = H;
  const g = c.getContext('2d'), n = W.db.length, gate = $('gate').checked && !$('mute').checked, gdb = +$('gateDb').value;
  const s0 = vStart(), L = vLen();
  for (let x = 0; x < Wd; x++) {
    const t0 = s0 + x / Wd * L, t1 = s0 + (x + 1) / Wd * L;
    const i0 = Math.floor(t0 / W.step), i1 = Math.max(i0 + 1, Math.floor(t1 / W.step));
    let m = -90; for (let i = i0; i < i1 && i < n; i++) m = Math.max(m, W.db[i]);
    const h = Math.max(1, (m + 60) / 60 * (H - 12));
    g.fillStyle = gate && m < gdb && inNoise((t0 + t1) / 2) ? 'rgba(90,95,105,.35)' : 'rgba(245,185,65,.8)';
    g.fillRect(x, (H - 6 - h) / 2, 1, h);
  }
  if (gate) { const gh = Math.max(1, (gdb + 60) / 60 * (H - 12)); g.fillStyle = 'rgba(239,107,107,.9)'; g.fillRect(0, Math.round((H - 6 - gh) / 2), Wd, 2); g.fillRect(0, Math.round((H - 6 + gh) / 2) - 2, Wd, 2); }
  $('bar').style.backgroundImage = `url(${c.toDataURL()})`;
}

// ---------- 내보내기 ----------
function videoArgs(m, q) {
  const W2 = q === 1080 ? 1080 : 720, H2 = q === 1080 ? 1920 : 1280;
  if (m === 'c') return ['-vf', `scale=${W2}:${H2}:force_original_aspect_ratio=increase,crop=${W2}:${H2},setsar=1`];
  if (m === 'b') return ['-filter_complex', `[0:v]split=2[a][b];[a]scale=${W2 / 4}:${H2 / 4}:force_original_aspect_ratio=increase,crop=${W2 / 4}:${H2 / 4},boxblur=8:3,scale=${W2}:${H2}[bg];[b]scale=${W2}:${H2}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`, '-map', '[v]', '-map', '0:a?'];
  return [];
}
// 잡음 제거 구간을 이 출력 구간 기준 시간으로 바꾼다 (출력은 0초부터 시작하므로)
function gateRanges(s, e) {
  if (!noise.length) return null;                                  // null = 전체에 적용
  return noise.map(([a, b]) => [Math.max(a, s) - s, Math.min(b, e) - s]).filter(([a, b]) => b - a > 0.05);
}
function audioArgs(a, s, e) {
  if (!cur.audio || a.mute) return ['-an'];
  const len = e - s, f = [];
  if (a.gate) {
    const gr = gateRanges(s, e);
    const base = `agate=mode=downward:threshold=${Math.pow(10, a.gateDb / 20).toFixed(6)}:ratio=9000:range=0.0001:attack=5:release=250:detection=peak`;
    if (gr === null) f.push(base);
    else if (gr.length) f.push(`${base}:enable='${gr.map(([x, y]) => `between(t,${x.toFixed(2)},${y.toFixed(2)})`).join('+')}'`);
  }
  if (a.normalize) f.push('loudnorm=I=-14:TP=-1.5:LRA=11');
  else if (Math.abs(a.gain - 1) > 0.001) f.push(`volume=${a.gain.toFixed(3)}`);
  const fi = Math.min(a.fadeIn, len / 2), fo = Math.min(a.fadeOut, len / 2);
  if (fi > 0) f.push(`afade=t=in:st=0:d=${fi.toFixed(2)}`);
  if (fo > 0) f.push(`afade=t=out:st=${Math.max(0, len - fo).toFixed(2)}:d=${fo.toFixed(2)}`);
  if (a.normalize) f.push('alimiter=limit=0.89'); else if (a.gain > 1.001) f.push('alimiter=limit=0.95');
  return [...(f.length ? ['-af', f.join(',')] : []), '-c:a', 'aac', '-b:a', '160k', '-ar', '48000'];
}
const audioChanged = (a, s, e) => a.mute || a.normalize || Math.abs(a.gain - 1) > 0.001 || a.fadeIn > 0 || a.fadeOut > 0 || (a.gate && (gateRanges(s, e) === null || gateRanges(s, e).length > 0));
const audioTag = (a, s, e) => a.mute ? '_무음' : (a.gate && (gateRanges(s, e) === null || gateRanges(s, e).length) ? '_잡음제거' : '') + (a.normalize ? '_소리맞춤' : Math.abs(a.gain - 1) > 0.001 ? `_소리${Math.round(a.gain * 100)}` : '');
let cancelled = false;
$('cutBtn').onclick = async () => {
  if (!cur?.inPath || busy) return;
  const bad = segs.findIndex(s => s[1] <= s[0]); if (bad >= 0) { say(`구간 ${bad + 1}: 끝이 시작보다 앞입니다`, 'err'); return; }
  const m = mode(), q = quality(), a = audioOpts(), base = cur.name.replace(/\.[^.]+$/, '');
  // 긴 영상 전체를 폰에서 다시 만들면 아주 오래 걸리고 메모리가 모자라 실패한다 → 구간을 정하게 한다
  if (!segs.length && cur.duration > LONG) { say(`${fmt(cur.duration)}짜리 영상 전체는 폰에서 처리하기 어렵습니다. 필요한 부분을 구간으로 찍어 주세요.`, 'err'); return; }
  const long = segs.find(([s, e]) => e - s > 600 && !(m === 'n' && !audioChanged(a, s, e)));
  if (long && !confirm(`${fmt(long[1] - long[0])}짜리 긴 구간이 있습니다. 폰에서는 오래 걸리고 메모리가 모자라 실패할 수 있습니다. 계속할까요?`)) return;
  if (waving) await resetEngine();                                  // 긴 파형 분석 중이면 멈추고 내보내기 먼저
  const list = segs.length ? segs.map(s => [...s]) : [[0, cur.duration]];
  busy = true; cancelled = false; render(); say('');
  $('prog').hidden = false; $('pbar').value = 0;
  const started = Date.now();
  try {
    for (const [i, [s, e]] of list.entries()) {
      const whole = s <= 0.01 && e >= cur.duration - 0.05, copy = m === 'n' && !audioChanged(a, s, e);   // 화면·소리를 안 바꾸면 다시 만들지 않고 그대로 잘라 거의 바로 끝남
      const name = `${base}_${whole ? '전체' : `${String(i + 1).padStart(2, '0')}_${fname(s)}-${fname(e)}`}${m === 'n' ? '' : '_세로'}${audioTag(a, s, e)}.mp4`;
      const out = `/out${i}.mp4`;
      const args = ['-hide_banner', '-loglevel', 'info', '-y', '-ss', String(s), '-to', String(e), '-i', cur.inPath];
      if (copy) args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
      else args.push(...videoArgs(m, q), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', q === 1080 ? '22' : '23', '-pix_fmt', 'yuv420p', ...audioArgs(a, s, e));
      args.push('-movflags', '+faststart', out);
      const code = await run(args, p => {
        $('pbar').value = (i + p) / list.length * 100;
        const el = (Date.now() - started) / 1000, done = (i + p) / list.length;
        $('ptext').textContent = `${i + 1}/${list.length}번째 ${Math.round(p * 100)}%` + (done > 0.05 ? ` · 남은 시간 약 ${fmt(Math.max(1, el / done - el)).replace(/\.\d$/, '')}` : ' · 처리 중…');
      });
      if (cancelled) throw new Error('멈췄습니다');
      if (code !== 0) throw new Error(logs.slice(-3).join(' / ') || '처리 실패');
      const data = await ff.readFile(out); await ff.deleteFile(out);
      results.push({ name, blob: new Blob([data.buffer], { type: 'video/mp4' }) });
      renderResults();
    }
    say(`✅ ${list.length}개 완료 (${fmt((Date.now() - started) / 1000).replace(/\.\d$/, '')}). 아래에서 저장하세요.`, 'ok');
  } catch (err) {
    say(cancelled ? '멈췄습니다.' : '❌ ' + (/memory|OOM|abort/i.test(err.message) ? '폰 메모리가 모자랍니다. 구간을 짧게 하거나 720p로 해 보세요.' : err.message), 'err');
  } finally { busy = false; $('prog').hidden = true; render(); }
};
$('cancelBtn').onclick = async () => {
  if (!busy) return;
  cancelled = true; say('멈추는 중…');
  try { await resetEngine(); } catch { }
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
window.vc = {
  ready: () => engine().then(() => true, e => '실패: ' + e.message), logs: () => logs.slice(), cur: () => cur && { duration: cur.duration, w: cur.w, h: cur.h },
  setSegs: s => { segs = s; sel = -1; render(); }, setNoise: s => { noise = s; render(); applyAudio(); }, clearResults: () => { results = []; renderResults(); }, results: () => results,
  view: () => ({ ...view, vStart: vStart(), vLen: vLen() }), wave: () => !!W,
};
// 앱 설치(홈 화면에 추가)와 오프라인 사용
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => { });
// 처리 엔진은 미리 받아 둔다 (영상을 고르기 전에 준비되게)
engine().catch(() => { });
