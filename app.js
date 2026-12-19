// AR Laser Tag Party – phone app (v4).
// The phone is the blaster: the back camera fills the screen, an on-phone AI model finds people,
// and a shot with a person under the crosshair is a hit. No AR session and no calibration, so it
// works the same on Android and iPhone. Phones talk through a public MQTT relay; the host phone
// runs the match rules (game.js).
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const show = (id, on) => $(id).classList.toggle('hide', !on);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rand = (n = 8) => Math.random().toString(36).slice(2, 2 + n);
const myId = rand(10);
const TEAMC = { red: '#ff3b4e', blue: '#3aa8ff', '': '#19e6ff' };
const FFA_C = ['#19e6ff', '#ffd23f', '#b46bff', '#3ddc78', '#ff8a3d', '#ff2d6f'];
const W = LT.WEAPONS;
const D2R = Math.PI / 180;

// ================================================================== relay (public MQTT over secure WebSocket)
const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081'];
class Relay {
  constructor(room) { this.room = room; this.handlers = {}; }
  topic(ch) { return `arlasertag/v4/${this.room}/${ch}`; }
  async connect() {
    if (params.has('local')) { this.bc = new BroadcastChannel('arlt4-' + this.room); this.bc.onmessage = (e) => this.deliver(e.data.ch, e.data.m); this.name = 'local'; return; }
    if (!window.mqtt) throw new Error('The network library did not load. Check the internet and reload.');
    for (const url of BROKERS) { try { await this.tryBroker(url); this.name = url.split('/')[2].split(':')[0]; return; } catch (e) { /* next */ } }
    throw new Error('Could not reach the game server. Check the internet and try again.');
  }
  tryBroker(url) {
    return new Promise((resolve, reject) => {
      const c = mqtt.connect(url, { clientId: 'arlt_' + myId + rand(4), clean: true, connectTimeout: 6000, reconnectPeriod: 2000, keepalive: 20 });
      const timer = setTimeout(() => { try { c.end(true); } catch (e) {} reject(new Error('timeout')); }, 7000);
      c.on('connect', () => { clearTimeout(timer); this.c = c; c.subscribe(this.topic('#')); resolve(); });
      c.on('message', (topic, payload) => { let m; try { m = JSON.parse(payload.toString()); } catch (e) { return; } this.deliver(topic.slice(topic.lastIndexOf('/') + 1), m); });
      c.on('error', () => {});
    });
  }
  pub(ch, m) { if (this.bc) this.bc.postMessage({ ch, m }); else if (this.c && this.c.connected) this.c.publish(this.topic(ch), JSON.stringify(m), { qos: 0 }); }
  on(ch, fn) { this.handlers[ch] = fn; }
  deliver(ch, m) { const f = this.handlers[ch]; if (f && m && typeof m === 'object') f(m); }
  close() { try { this.c && this.c.end(true); } catch (e) {} try { this.bc && this.bc.close(); } catch (e) {} }
}

// ================================================================== sensors: camera, compass/motion, GPS
let stream = null, camOk = false, locOk = false, motOk = false;
const geo = { fix: null, watch: null };
const zee = new THREE.Vector3(0, 0, 1), eul = new THREE.Euler(), q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
const devQ = new THREE.Quaternion(), absQ = new THREE.Quaternion(), fwdV = new THREE.Vector3();
let gotDev = 0, gotAbs = 0, compassDeg = null, iosYawFix = null;
function toQ(q, e) {
  const orient = ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * D2R;
  eul.set(e.beta * D2R, e.alpha * D2R, -e.gamma * D2R, 'YXZ');
  q.setFromEuler(eul).multiply(q1).multiply(q0.setFromAxisAngle(zee, -orient));
}
const yawOf = (q) => { fwdV.set(0, 0, -1).applyQuaternion(q); return Math.atan2(-fwdV.x, -fwdV.z); };
addEventListener('deviceorientationabsolute', (e) => { if (e.alpha == null) return; toQ(absQ, e); gotAbs = performance.now(); motOk = true; });
addEventListener('deviceorientation', (e) => {
  if (e.alpha == null) return;
  toQ(devQ, e); gotDev = performance.now(); motOk = true;
  if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) { // iPhone: compass heading of the screen's top edge
    compassDeg = e.webkitCompassHeading;
    const fix = -compassDeg * D2R - yawOf(devQ); // turn the gyro frame so that -Z is north
    iosYawFix = iosYawFix === null ? fix : iosYawFix + LT.wrap180((fix - iosYawFix) / D2R) * D2R * 0.05;
  }
});
const qFix = new THREE.Quaternion(), UP = new THREE.Vector3(0, 1, 0);
// Phone orientation in a world where -Z is north and +Y is up. Returns false if no sensor data.
function sensorQ(out) {
  const now = performance.now();
  if (now - gotAbs < 500) { out.copy(absQ); return true; }
  if (now - gotDev < 500) { out.copy(devQ); if (iosYawFix !== null) out.premultiply(qFix.setFromAxisAngle(UP, iosYawFix)); return true; }
  return false;
}
function hasCompass() { const now = performance.now(); return now - gotAbs < 500 || (now - gotDev < 500 && iosYawFix !== null); }
function startGeo() {
  if (geo.watch !== null || !navigator.geolocation) return;
  geo.watch = navigator.geolocation.watchPosition((p) => { geo.fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || 99 }; locOk = true; }, () => {}, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

// ================================================================== 1. permission screen
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function permState(id, ok, txt) { const el = $(id); el.classList.toggle('ok', ok === true); el.classList.toggle('no', ok === false); el.querySelector('.st').textContent = ok === true ? '✓' : ok === false ? '✕' : '…'; if (txt) el.querySelector('small').textContent = txt; }
$('permBtn').addEventListener('click', async () => {
  $('permBtn').disabled = true; $('permErr').textContent = ''; $('permHelp').textContent = '';
  loadDetector(); // start downloading the AI model straight away (once; it stays on the phone)
  // iPhone: motion permission must be asked first, straight from the tap
  let motP = Promise.resolve('granted');
  try { if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') motP = DeviceOrientationEvent.requestPermission(); } catch (e) { motP = Promise.resolve('denied'); }
  permState('pCam'); permState('pLoc'); permState('pMot');
  const camP = (async () => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no camera API (open the link in Chrome or Safari, over https)');
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      camOk = true; permState('pCam', true);
    } catch (e) { permState('pCam', false, e.name === 'NotAllowedError' ? 'Blocked. Allow the camera for this site.' : 'Not available: ' + e.message); }
  })();
  const locP = new Promise((res) => {
    if (!navigator.geolocation) { permState('pLoc', false, 'Not available in this browser'); return res(); }
    navigator.geolocation.getCurrentPosition((p) => { geo.fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || 99 }; locOk = true; permState('pLoc', true, p.coords.accuracy > 30 ? `Allowed (±${Math.round(p.coords.accuracy)} m now, better outdoors)` : null); startGeo(); res(); },
      (e) => { permState('pLoc', false, e.code === 1 ? 'Blocked. Allow precise location for this site.' : 'No GPS fix yet. It keeps trying in the game.'); if (e.code !== 1) startGeo(); res(); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  });
  const motR = await motP.catch(() => 'denied');
  await new Promise((r) => setTimeout(r, 900)); // give the sensor a moment to report
  if (motOk) permState('pMot', true);
  else if (motR !== 'granted') permState('pMot', false, 'Blocked. Allow motion for this site. Hits still work.');
  else permState('pMot', false, 'No motion sensor found. Hits still work.');
  await camP; await locP;
  $('permBtn').disabled = false;
  if (camOk) { setTimeout(() => { if (phase !== 'menu' || solo) return; show('sPerm', false); show('sMenu', true); }, 500); return; }
  $('permBtn').textContent = 'Try again';
  $('permErr').textContent = 'The camera is needed to play.';
  $('permHelp').innerHTML = isIOS ? 'iPhone: Settings › Safari › Camera › Allow, then reload this page.'
    : 'Android: tap the icon left of the web address › Permissions › Camera › Allow, then reload. <a href="#" id="noCam">Continue without the camera (test mode)</a>';
  const nc = $('noCam'); if (nc) nc.addEventListener('click', (e) => { e.preventDefault(); show('sPerm', false); show('sMenu', true); });
});

// ================================================================== install on the phone (app icon, works offline)
const standalone = matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches || navigator.standalone === true;
let installEvt = null;
if ('serviceWorker' in navigator && !params.has('fake')) navigator.serviceWorker.register('sw.js').catch(() => {});
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
addEventListener('appinstalled', () => { show('installBtn', false); $('installTip').textContent = 'Installed. Open it from your home screen.'; });
if (!standalone) show('installBtn', true);
$('installBtn').addEventListener('click', async () => {
  if (installEvt) { installEvt.prompt(); try { const r = await installEvt.userChoice; if (r.outcome === 'accepted') show('installBtn', false); } catch (e) {} installEvt = null; return; }
  $('installTip').textContent = isIOS ? 'In Safari tap Share (the square with an arrow), then "Add to Home Screen".'
    : 'Open the browser menu (⋮ at the top right) and tap "Install app" or "Add to Home screen".';
});
// iPhone home-screen icon (iOS ignores the SVG icon): draw it once as a PNG
try {
  const c = document.createElement('canvas'); c.width = c.height = 180; const g = c.getContext('2d');
  g.fillStyle = '#05060b'; g.fillRect(0, 0, 180, 180);
  g.strokeStyle = '#19e6ff'; g.lineWidth = 10; g.beginPath(); g.arc(90, 90, 52, 0, 7); g.stroke();
  g.lineWidth = 8; g.beginPath(); g.moveTo(90, 20); g.lineTo(90, 58); g.moveTo(90, 122); g.lineTo(90, 160); g.moveTo(20, 90); g.lineTo(58, 90); g.moveTo(122, 90); g.lineTo(160, 90); g.stroke();
  g.fillStyle = '#ff2d6f'; g.beginPath(); g.arc(90, 90, 12, 0, 7); g.fill();
  const l = document.createElement('link'); l.rel = 'apple-touch-icon'; l.href = c.toDataURL('image/png'); document.head.appendChild(l);
} catch (e) {}

// ================================================================== 2. menu, rooms, networking
let relay = null, room = '', isHost = false, game = null, hostTag = '', welcomed = false, welcomeAt = 0, offset = 0;
let solo = false, phase = 'menu', mode = 'ffa', st = null, myName = 'Player';
const names = {};
try { const s = JSON.parse(localStorage.getItem('arlt4') || '{}'); if (s.name) $('name').value = s.name; } catch (e) {}
if (params.get('room')) $('room').value = params.get('room').toUpperCase().slice(0, 4);
const saveName = () => { myName = ($('name').value.trim() || 'Player').slice(0, 16); try { localStorage.setItem('arlt4', JSON.stringify({ name: myName })); } catch (e) {} };

function up(m) { if (isHost) game.handle(myId, m); else if (relay) relay.pub('up', Object.assign({ from: myId }, m)); }
const CODE = 'ABCDEFGHJKMNPQRSTUVWXYZ';
async function openRoom(code, host, m) {
  saveName(); $('menuErr').textContent = '';
  ['mFfa', 'mTeam', 'joinBtn'].forEach((id) => ($(id).disabled = true));
  room = code; relay = new Relay(room);
  try { await relay.connect(); } catch (e) { $('menuErr').textContent = e.message; ['mFfa', 'mTeam', 'joinBtn'].forEach((id) => ($(id).disabled = false)); relay = null; return; }
  relay.on('down', (msg) => onDown(msg, false));
  if (host) {
    isHost = true; hostTag = rand(6);
    game = new LT.Game((msg, to) => { const o = Object.assign({}, msg, { h_: hostTag }); if (to) o.to = to; onDown(o, true); relay.pub('down', o); }, myId, m);
    relay.on('up', (msg) => { if (typeof msg.from === 'string' && msg.from !== myId && msg.from.length < 40) game.handle(msg.from, msg); });
    setInterval(() => game.tick(), 100);
  }
  try { history.replaceState(null, '', '?room=' + room + (params.has('local') ? '&local' : '')); } catch (e) {}
  $('roomCode').textContent = room;
  show('sMenu', false); show('sRoom', true); phase = 'lobby';
  startGeo(); loadDetector();
  const hello = () => { if (!welcomed) up({ type: 'hello', name: myName }); };
  hello(); setInterval(hello, 1000);
  setInterval(() => { if (welcomed) up({ type: 'ping', c: Date.now() }); }, 1500);
  setInterval(sendPose, 200);
  setTimeout(() => { if (!welcomed) $('netNote').textContent = `No host found in room ${room}. Check the code with the host.`; }, 6000);
}
$('mFfa').addEventListener('click', () => { let c = ''; for (let i = 0; i < 4; i++) c += CODE[Math.floor(Math.random() * CODE.length)]; openRoom(c, true, 'ffa'); });
$('mTeam').addEventListener('click', () => { let c = ''; for (let i = 0; i < 4; i++) c += CODE[Math.floor(Math.random() * CODE.length)]; openRoom(c, true, 'team'); });
$('joinBtn').addEventListener('click', () => { const c = $('room').value.trim().toUpperCase(); if (!/^[A-Z]{4}$/.test(c)) { $('menuErr').textContent = 'Enter the 4-letter room code.'; return; } openRoom(c, false); });
$('startBtn').addEventListener('click', () => up({ type: 'start' }));
$('againBtn').addEventListener('click', () => { if (isHost) up({ type: 'start' }); });
$('tRed').addEventListener('click', () => up({ type: 'team', team: 'red' }));
$('tBlue').addEventListener('click', () => up({ type: 'team', team: 'blue' }));
$('leaveBtn').addEventListener('click', leave); $('menuBtn').addEventListener('click', leave); $('exit').addEventListener('click', leave);
function leave() { try { if (relay) up({ type: 'bye' }); } catch (e) {} setTimeout(() => { location.href = location.pathname + (params.has('local') ? '?local' : ''); }, 150); }

function heading() { if (!hasCompass() || !sensorQ(tq)) return null; return ((-yawOf(tq) / D2R) % 360 + 360) % 360; }
const tq = new THREE.Quaternion();
function sendPose() {
  if (!welcomed) return;
  const m = { type: 'pose' }, h = heading();
  if (h !== null) m.h = Math.round(h * 10) / 10;
  if (sensorQ(tq)) { fwdV.set(0, 0, -1).applyQuaternion(tq); m.p = Math.round(Math.asin(Math.max(-1, Math.min(1, fwdV.y))) / D2R); } // tilt: is the phone held up?
  if (geo.fix) { m.lat = geo.fix.lat; m.lon = geo.fix.lon; m.acc = geo.fix.acc; }
  up(m);
}

const colorOf = (id) => {
  const p = st && st.players.find((q) => q.id === id);
  if (!p) return '#ccc';
  if (st.mode === 'team') return TEAMC[p.team];
  return FFA_C[st.players.indexOf(p) % FFA_C.length];
};
const nameOf = (id) => (names[id] || 'Player');
// why a shot did no damage (sent by the host), shown under the score for a moment
let missMsg = '', missUntil = 0;
function missText(w) {
  const [k, n, v] = String(w).split(':');
  if (k === 'nobody') return 'No body in the crosshair';
  if (k === 'protect') return 'Target just respawned (shielded)';
  if (k === 'none') return 'No other players in the match';
  if (k === 'away') return `${n} is turned away from you (${v}°): no damage`;
  if (k === 'gps') return `GPS says ${n} is ${v}° away from your aim`;
  if (k === 'far') return `${n} is ${v} m away`;
  return '';
}

function onDown(m, local) {
  if (!local && isHost && m.h_ === hostTag) return;
  if (m.to && m.to !== myId) return;
  switch (m.type) {
    case 'welcome':
      welcomed = true; welcomeAt = Date.now(); mode = m.mode; if (!isHost) offset = m.s - Date.now();
      $('netNote').textContent = isHost ? 'You are the host. Share the code.' : 'Connected to the host';
      break;
    case 'full': $('netNote').textContent = 'This room is full.'; break;
    case 'sig': if (typeof m.id === 'string' && Array.isArray(m.s)) { loadEmbedder(); try { sigs[m.id] = m.s.map(decSig); selfCache[m.id] = selfSim(sigs[m.id]); } catch (e) {} } break;
    case 'state': onState(m); break;
    case 'feed': feed(esc(m.text)); break;
    case 'shot':
      if (m.by !== myId && phase === 'play') sfx.far();
      if (m.by === myId && !m.hit && m.why) { missMsg = missText(m.why); missUntil = performance.now() + 1500; }
      break;
    case 'hit':
      if (m.target === myId) { hp = m.hp; hudHp(); hurt(); }
      if (m.by === myId) hitMarker(m.dmg);
      break;
    case 'elim':
      feed(`<b style="color:${colorOf(m.by)}">${esc(nameOf(m.by))}</b> ✕ <b style="color:${colorOf(m.target)}">${esc(nameOf(m.target))}</b>`);
      if (m.by === myId) { toast('ELIMINATED ' + nameOf(m.target).toUpperCase(), 1200); sfx.kill(); }
      if (m.target === myId) { alive = false; fireHeld = false; show('dead', true); $('deadBy').textContent = 'by ' + nameOf(m.by); deadUntil = performance.now() / 1000 + m.respawnMs / 1000; buzz([200, 80, 200]); }
      break;
    case 'respawn': if (m.id === myId) { alive = true; hp = 100; hudHp(); refill(); show('dead', false); toast('Back in!', 900); } break;
  }
}

function onState(m) {
  st = m; mode = m.mode;
  for (const p of m.players) names[p.id] = p.name;
  const me = m.players.find((p) => p.id === myId);
  if (welcomed && !me && Date.now() - welcomeAt > 3000) welcomed = false; // the host dropped me: say hello again
  if (me) { if (hp !== me.hp) { hp = me.hp; hudHp(); } if (alive && !me.alive) alive = false; }
  if (m.phase !== phase) enterPhase(m.phase);
  if (phase === 'lobby') renderRoom();
  if (phase === 'over') renderOver();
  if (phase === 'countdown') { $('cdN').textContent = Math.max(1, Math.ceil(m.cd / 1000)); }
  if (phase === 'play' || phase === 'countdown') renderScore();
}
function enterPhase(p) {
  const prev = phase; phase = p;
  show('sRoom', p === 'lobby'); show('sOver', p === 'over');
  const inMatch = p === 'countdown' || p === 'play';
  if (inMatch && !(prev === 'countdown' || prev === 'play')) beginMatch();
  if (!inMatch) endMatchView();
  show('center', p === 'countdown');
  if (p === 'play') { toast('FIGHT!', 900); sfx.go(); buzz(80); }
  if (p === 'countdown') { alive = true; hp = 100; hudHp(); refill(); show('dead', false); }
}
function renderRoom() {
  $('roomMode').textContent = st.mode === 'team' ? 'Team battle · red vs blue · up to 6' : 'Free-for-all · up to 4';
  show('teamPick', st.mode === 'team');
  const me = st.players.find((p) => p.id === myId);
  if (me) { $('tRed').setAttribute('aria-pressed', String(me.team === 'red')); $('tBlue').setAttribute('aria-pressed', String(me.team === 'blue')); }
  $('squad').innerHTML = st.players.map((p) => `<div class="pc" style="--c:${colorOf(p.id)}"><div class="av">${esc(p.name.slice(0, 1).toUpperCase())}</div><div><b>${esc(p.name)}${p.id === myId ? ' (you)' : ''}</b><br><small>${p.id === st.host ? 'Host' : 'Ready'}${st.mode === 'team' ? ' · ' + p.team + ' team' : ''}${p.gps ? ' · GPS ✓' : ''}${p.h !== null ? ' · compass ✓' : ''}</small></div>${p.id === myId ? `<small>${p.scanned ? 'scanned ✓' : 'not scanned'}</small>` : `<button class="scanBtn ${p.scanned ? 'done' : ''}" type="button" data-scan="${esc(p.id)}">${p.scanned ? 'SCANNED ✓' : 'SCAN (optional)'}</button>`}</div>`).join('');
  const enough = st.players.length >= 2;
  $('startBtn').classList.toggle('hide', !isHost);
  $('startBtn').disabled = !enough;
  $('roomHint').textContent = !enough ? 'Waiting for at least one more player…' : isHost ? 'Everyone in? Start the match!' : 'Waiting for the host to start…';
}
$('squad').addEventListener('click', (e) => { const b = e.target.closest('[data-scan]'); if (b) startScan(b.dataset.scan); });

// ---- outfit scan: point at a player and hold; 12 samples as they turn round
let scanning = null;
function startScan(id) {
  if (!stream) { toast('The camera is needed to scan', 2000); return; }
  loadDetector();
  loadEmbedder();
  scanning = { id, samples: [], last: 0, hold: false };
  $('scanWho').textContent = 'Scanning ' + nameOf(id); $('scanBar').firstChild.style.width = '0%';
  attachCam(); show('sRoom', false); show('sScan', true); show('gl', false);
}
function endScan(done) {
  if (!scanning) return;
  const s = scanning; scanning = null;
  show('sScan', false); show('cam', false); $('scanBoxes').innerHTML = ''; scanBoxEls.length = 0;
  if (phase === 'lobby') show('sRoom', true);
  if (done) { up({ type: 'scan', target: s.id, s: s.samples.map(encSig) }); toast(nameOf(s.id) + ' scanned ✓', 1500); buzz(60); }
}
const scanBoxEls = [];
function scanTick(nowMs) {
  const tip = $('scanTip');
  if (!det.ready || !det.emb) { tip.textContent = det.loading || det.embLoading ? 'Loading the scanner…' : 'Scanner unavailable. Check the internet.'; return; }
  const list = nowMs - det.at < FRESH() ? det.boxes : [], b = boxAtCross();
  while (scanBoxEls.length < list.length) { const d = document.createElement('div'); d.className = 'bx'; $('scanBoxes').appendChild(d); scanBoxEls.push(d); }
  scanBoxEls.forEach((el, i) => { const q = list[i]; if (!q) { el.style.display = 'none'; return; } el.style.display = 'block'; el.style.left = q.x0 + 'px'; el.style.top = q.y0 + 'px'; el.style.width = (q.x1 - q.x0) + 'px'; el.style.height = (q.y1 - q.y0) + 'px'; el.classList.toggle('lock', q === b); });
  tip.textContent = !b ? 'Put them in the crosshair, whole body if possible.' : scanning.hold ? 'Scanning… ask them to turn slowly all the way round.' : 'Got them. Hold SCAN.';
  if (scanning.hold && b && nowMs - scanning.last > 250) {
    const f = fingerprint(b);
    if (f) { scanning.samples.push(f); scanning.last = nowMs; buzz(15); }
    $('scanBar').firstChild.style.width = (100 * scanning.samples.length / 12) + '%';
    if (scanning.samples.length >= 12) endScan(true);
  }
}
const sh = $('scanHold');
sh.addEventListener('pointerdown', (e) => { e.preventDefault(); if (scanning) { scanning.hold = true; sh.classList.add('on'); } });
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => sh.addEventListener(ev, () => { if (scanning) scanning.hold = false; sh.classList.remove('on'); }));
$('scanCancel').addEventListener('click', () => endScan(false));

function renderScore() {
  const t = Math.ceil(st.left / 1000), clock = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  if (st.mode === 'team') $('scoreBar').innerHTML = `<span class="r">${st.score.red}</span><small>${clock}<br>to ${st.limit}</small><span class="b">${st.score.blue}</span>`;
  else {
    const me = st.players.find((p) => p.id === myId), lead = [...st.players].sort((a, b) => b.kills - a.kills)[0];
    $('scoreBar').innerHTML = `<span style="color:var(--cy)">${me ? me.kills : 0}</span><small>${clock}<br>to ${st.limit}</small><span style="color:var(--gold)">${lead ? lead.kills : 0}</span>`;
  }
}
function renderOver() {
  const r = st.results || {}, me = st.players.find((p) => p.id === myId);
  let txt;
  if (st.mode === 'team') txt = r.winner === 'draw' ? 'Draw' : me && me.team === r.winner ? 'Victory' : `${r.winner} team wins`;
  else txt = r.winner === myId ? 'Victory' : `${nameOf(r.winner)} wins`;
  $('winTxt').textContent = txt; $('winTxt').style.color = txt === 'Victory' ? 'var(--gold)' : 'var(--ink)';
  $('podium').innerHTML = [...st.players].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths).map((p, i) =>
    `<div class="pc" style="--c:${colorOf(p.id)}"><div class="av">${i + 1}</div><div><b>${esc(p.name)}</b><br><small>${p.kills} eliminations · ${p.deaths} deaths</small></div><small>${i === 0 ? '🏆' : ''}</small></div>`).join('');
  $('againBtn').classList.toggle('hide', !isHost);
}

// ================================================================== 3D layer (blaster, lasers, drones)
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.setClearColor(0x000000, 0);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.03, 200); scene.add(camera);
scene.add(new THREE.HemisphereLight(0xdfeaff, 0x30304a, 1.15));
const sun = new THREE.DirectionalLight(0xffffff, 0.7); sun.position.set(1, 3, 2); camera.add(sun);

// The blaster: a detailed rifle held at the bottom right, pointing at the crosshair
const gun = new THREE.Group(); camera.add(gun);
// the rifle model sits in its own group, turned so its side shows like in shooter games
const gunBody = new THREE.Group(); gunBody.position.set(0, -0.02, -0.2); gunBody.rotation.set(0.05, 0.32, -0.08); gunBody.scale.setScalar(0.8); gun.add(gunBody);
const mat = (c, e, metal = 0.55, rough = 0.4) => new THREE.MeshStandardMaterial({ color: c, metalness: metal, roughness: rough, emissive: e || 0x000000 });
const gunmetal = mat(0x5a626f, 0, 0.75, 0.32), polymer = mat(0x30343c, 0, 0.1, 0.7), steel = mat(0x9aa3b0, 0, 0.9, 0.22), tan = mat(0x8f8064, 0, 0.15, 0.7);
const dark = polymer, mid = gunmetal; // also used by the drones
const glowMat = new THREE.MeshBasicMaterial({ color: 0x19e6ff });
const lensMat = new THREE.MeshStandardMaterial({ color: 0x1a3a55, metalness: 0.2, roughness: 0.05, emissive: 0x0a2233, transparent: true, opacity: 0.85 });
const B = (s, p, m, r) => { const x = new THREE.Mesh(new THREE.BoxGeometry(...s), m); x.position.set(...p); if (r) x.rotation.set(...r); gunBody.add(x); return x; };
const Cy = (rt, rb, h, p, m, seg = 20, axis = 'z') => { const x = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), m); if (axis === 'z') x.rotation.x = Math.PI / 2; x.position.set(...p); gunBody.add(x); return x; };
// receiver (upper + lower)
B([0.058, 0.05, 0.27], [0, 0.012, -0.03], gunmetal); B([0.054, 0.042, 0.2], [0, -0.032, -0.01], gunmetal);
B([0.06, 0.008, 0.27], [0, 0.04, -0.03], steel);                                // top plate
for (let i = 0; i < 14; i++) B([0.05, 0.008, 0.009], [0, 0.048, -0.15 + i * 0.019], gunmetal); // picatinny rail teeth
B([0.004, 0.022, 0.06], [0.031, 0.012, 0.0], polymer);                          // ejection port cover
B([0.012, 0.012, 0.03], [0.034, 0.03, 0.07], steel);                            // charging handle
B([0.006, 0.008, 0.012], [0.031, -0.012, 0.05], glowMat);                       // status light
// handguard with vents and a glow strip
B([0.068, 0.068, 0.26], [0, 0.004, -0.29], polymer);
for (let i = 0; i < 6; i++) { B([0.071, 0.012, 0.022], [0, 0.012, -0.2 - i * 0.034], gunmetal); B([0.071, 0.01, 0.022], [0, -0.016, -0.2 - i * 0.034], gunmetal); }
B([0.002, 0.006, 0.22], [0.035, -0.002, -0.29], glowMat); B([0.002, 0.006, 0.22], [-0.035, -0.002, -0.29], glowMat);
B([0.03, 0.028, 0.09], [0, -0.048, -0.3], polymer);                              // vertical foregrip base
B([0.028, 0.075, 0.03], [0, -0.09, -0.29], polymer, [0.12, 0, 0]);               // foregrip
// barrel and muzzle brake
Cy(0.012, 0.012, 0.16, [0, 0.008, -0.49], steel);
Cy(0.021, 0.021, 0.06, [0, 0.008, -0.585], gunmetal, 6);
for (let i = 0; i < 3; i++) B([0.046, 0.006, 0.008], [0, 0.008, -0.567 - i * 0.016], polymer);
// magazine, pistol grip, trigger guard
B([0.034, 0.13, 0.07], [0, -0.105, -0.08], tan, [-0.2, 0, 0]); B([0.038, 0.012, 0.074], [0, -0.17, -0.093], polymer, [-0.2, 0, 0]);
B([0.036, 0.11, 0.045], [0, -0.1, 0.075], polymer, [0.32, 0, 0]);
B([0.008, 0.006, 0.06], [0, -0.065, 0.02], gunmetal); B([0.004, 0.02, 0.004], [0, -0.058, 0.01], steel);
// stock
B([0.03, 0.03, 0.12], [0, -0.005, 0.18], gunmetal); B([0.05, 0.085, 0.15], [0, -0.02, 0.29], polymer); B([0.054, 0.1, 0.02], [0, -0.025, 0.37], tan);
B([0.044, 0.026, 0.12], [0, 0.034, 0.27], polymer);                              // cheek rest
// red-dot optic
B([0.03, 0.014, 0.05], [0, 0.06, -0.04], gunmetal);
Cy(0.024, 0.024, 0.085, [0, 0.087, -0.045], polymer, 24);
Cy(0.026, 0.026, 0.012, [0, 0.087, -0.09], gunmetal, 24); Cy(0.026, 0.026, 0.012, [0, 0.087, 0.0], gunmetal, 24);
const lens = Cy(0.02, 0.02, 0.003, [0, 0.087, -0.094], lensMat, 24);
B([0.012, 0.012, 0.022], [0.029, 0.087, -0.045], gunmetal);                      // brightness knob
// side flashlight on the handguard
Cy(0.012, 0.012, 0.06, [-0.045, -0.005, -0.33], gunmetal, 16); Cy(0.011, 0.011, 0.002, [-0.045, -0.005, -0.361], new THREE.MeshBasicMaterial({ color: 0xeaf6ff }), 16);
const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.008, -0.62); gunBody.add(muzzle);
const flashM = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), new THREE.MeshBasicMaterial({ color: 0xbff6ff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending })); flashM.scale.set(1, 1, 2.2); muzzle.add(flashM); flashM.visible = false;
const flashL = new THREE.PointLight(0x9ff0ff, 0, 1.2); muzzle.add(flashL);
const gunLight = new THREE.PointLight(0xffffff, 0.9, 1.5); gunLight.position.set(0.25, 0.25, 0.1); camera.add(gunLight);
const GUNPOS = new THREE.Vector3();
let recoil = 0, flashUntil = 0, swapT = 0;

const tracers = [];
function tracer(from, to, color, w = 0.018) {
  const len = from.distanceTo(to); if (len < 0.05) return;
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, w, len), new THREE.MeshBasicMaterial({ color, transparent: true, blending: THREE.AdditiveBlending }));
  m.position.copy(from).add(to).multiplyScalar(0.5); m.lookAt(to); scene.add(m); tracers.push({ m, born: performance.now() / 1000 });
}

// ================================================================== aiming
const camQ = new THREE.Quaternion();
let dragYaw = 0, dragPitch = 0, usingDrag = false;
function aim() {
  if (sensorQ(camQ)) { camera.quaternion.copy(camQ); usingDrag = false; }
  else { usingDrag = true; camera.quaternion.setFromEuler(eul.set(dragPitch, dragYaw, 0, 'YXZ')); }
  camera.updateMatrixWorld(true);
}
let drag = null;
addEventListener('pointerdown', (e) => { if (phase !== 'play' && !solo) return; if (e.target.closest('button')) return; drag = { x: e.clientX, y: e.clientY, moved: false }; });
addEventListener('pointermove', (e) => {
  if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
  if (usingDrag) { dragYaw -= dx * 0.005; dragPitch = Math.max(-1.3, Math.min(1.3, dragPitch - dy * 0.005)); }
  drag.x = e.clientX; drag.y = e.clientY;
});
addEventListener('pointerup', () => { if (drag && !drag.moved) { pulled(); released(); } drag = null; });

// ================================================================== live camera: person detection
// Main engine (vision.js): the YOLOv10n person detector on WebGPU, or WebAssembly if the phone has no WebGPU.
// The model is downloaded once and kept on the phone. MediaPipe is only a last fallback, and it
// also provides the small "outfit fingerprint" model used by the optional player scan.
const det = { ready: false, loading: false, last: 0, at: 0, boxes: [], engine: '' };
const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const fakePerson = params.has('fake'); let fakeOn = false;
const FRESH = () => (det.engine === 'MediaPipe' ? 800 : Math.max(450, Math.min(1500, 3 * LTV.state.ms + 150))); // how long a detection counts (slower phones: longer)
function aiStatus() {
  const s = LTV.state;
  if (s.ready) { det.ready = true; det.engine = s.backend === 'webgpu' ? 'WebGPU' : 'WebAssembly'; }
  det.loading = s.loading || !!det.mpLoading;
  const row = $('pAI');
  if (!row) return;
  if (det.ready) permState('pAI', true, `Ready on this phone · ${det.engine}${det.engine === 'WebGPU' ? ' (graphics chip, fast)' : ''}${s.cached ? ' · saved' : ''}`);
  else if (det.loading) permState('pAI', undefined, s.progress && s.progress < 1 ? `Downloading the AI model ${Math.round(s.progress * 100)}% (${s.mb} MB, once)` : 'Starting the AI engine…');
  else if (s.error) permState('pAI', false, 'Could not load: ' + s.error);
  $('aiNote').textContent = det.ready ? `AI vision: ${det.engine} ✓` : det.loading ? 'AI vision: loading…' : '';
}
function loadDetector() {
  if (fakePerson || det.ready || det.loading || LTV.state.loading) return;
  if (LTV.state.error) { loadMpDetector(); return; }
  LTV.init(aiStatus).then(() => { if (!LTV.state.ready) loadMpDetector(); });
}
let mpLib = null, mpFiles = null;
async function mpBase() { if (!mpLib) { const m = await import(MP + '/vision_bundle.mjs'); mpFiles = await m.FilesetResolver.forVisionTasks(MP + '/wasm'); mpLib = m; } return mpLib; }
async function loadMpDetector() {
  if (det.ready || det.mpLoading) return;
  det.mpLoading = true; aiStatus();
  try {
    const mp = await mpBase();
    const opts = (delegate) => ({ baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite', delegate },
      runningMode: 'VIDEO', scoreThreshold: 0.4, maxResults: 6, categoryAllowlist: ['person'] });
    try { det.model = await mp.ObjectDetector.createFromOptions(mpFiles, opts('GPU')); } catch (e) { det.model = await mp.ObjectDetector.createFromOptions(mpFiles, opts('CPU')); }
    det.ready = true; det.engine = 'MediaPipe';
  } catch (e) { toast('Target scanner could not load (' + (e.message || e) + '). Check the internet.', 3500); }
  det.mpLoading = false; aiStatus();
}
// the optional outfit scan: a small model turns a person's picture into an "appearance fingerprint"
async function loadEmbedder() {
  if (det.emb || det.embLoading || fakePerson) return;
  det.embLoading = true;
  try {
    const mp = await mpBase();
    const eo = (delegate) => ({ baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite', delegate }, runningMode: 'IMAGE', l2Normalize: true });
    try { det.emb = await mp.ImageEmbedder.createFromOptions(mpFiles, eo('GPU')); } catch (e) { det.emb = await mp.ImageEmbedder.createFromOptions(mpFiles, eo('CPU')); }
  } catch (e) { toast('Outfit scanner could not load (' + (e.message || e) + ')', 3000); }
  det.embLoading = false;
}
function runDetection() {
  const v = $('cam');
  if (!v.videoWidth || v.readyState < 2) return;
  if (LTV.state.ready) {
    LTV.detect(v, innerWidth, innerHeight).then((b) => { if (b) { det.boxes = b; det.at = performance.now(); } })
      .catch((e) => { if (!det.failNoted) { det.failNoted = true; toast('AI vision error: ' + ((e && e.message) || e), 3000); } });
    return;
  }
  if (!det.model) return;
  try {
    const r = det.model.detectForVideo(v, performance.now());
    const s = Math.max(innerWidth / v.videoWidth, innerHeight / v.videoHeight), ox = (innerWidth - v.videoWidth * s) / 2, oy = (innerHeight - v.videoHeight * s) / 2;
    det.boxes = (r.detections || []).map((d) => { const b = d.boundingBox; return { x0: ox + b.originX * s, y0: oy + b.originY * s, x1: ox + (b.originX + b.width) * s, y1: oy + (b.originY + b.height) * s }; });
    det.at = performance.now();
  } catch (e) { det.ready = false; toast('Target scanner stopped (' + (e.message || e) + ')', 3000); }
}
const isEnemyId = (id) => { if (!st) return true; const me = st.players.find((p) => p.id === myId), o = st.players.find((p) => p.id === id); return !(st.mode === 'team' && me && o && me.team === o.team); };
function personInCross() {
  if (fakePerson) return fakeOn;
  if (performance.now() - det.at > FRESH()) return false;
  const cx = innerWidth / 2, cy = innerHeight / 2;
  return det.boxes.some((b) => { const px = (b.x1 - b.x0) * 0.18, py = (b.y1 - b.y0) * 0.05; return cx >= b.x0 - px && cx <= b.x1 + px && cy >= b.y0 - py && cy <= b.y1 + py; });
}
// ---- who is that? Outfit fingerprints (AI embedding + clothing colours) and matching
const sigs = {};             // player id -> [{e: Float32Array, h: Float32Array}]
const cropC = document.createElement('canvas'); cropC.width = 96; cropC.height = 192;
const cropX = cropC.getContext('2d', { willReadFrequently: true });
function boxAtCross() {
  if (performance.now() - det.at > FRESH()) return null;
  const cx = innerWidth / 2, cy = innerHeight / 2; let best = null, bd = Infinity;
  for (const b of det.boxes) {
    const px = (b.x1 - b.x0) * 0.12;
    if (cx < b.x0 - px || cx > b.x1 + px || cy < b.y0 || cy > b.y1) continue;
    const d = Math.abs((b.x0 + b.x1) / 2 - cx); if (d < bd) { bd = d; best = b; }
  }
  return best;
}
function fingerprint(b) {
  const v = $('cam'); if (!v.videoWidth || !det.emb) return null;
  const s = Math.max(innerWidth / v.videoWidth, innerHeight / v.videoHeight), ox = (innerWidth - v.videoWidth * s) / 2, oy = (innerHeight - v.videoHeight * s) / 2;
  const sx = Math.max(0, (b.x0 - ox) / s), sy = Math.max(0, (b.y0 - oy) / s);
  const sw = Math.min(v.videoWidth - sx, (b.x1 - b.x0) / s), sh = Math.min(v.videoHeight - sy, (b.y1 - b.y0) / s);
  if (sw < 8 || sh < 8) return null;
  cropX.drawImage(v, sx, sy, sw, sh, 0, 0, 96, 192);
  return fpFromCrop();
}
function fpFromCrop() {
  // clothing colours: torso and legs only (skip the edges and the head), 8 hues x 3 saturations + 4 greys
  const px = cropX.getImageData(14, 34, 68, 150).data, h = new Float32Array(28); let n = 0;
  for (let i = 0; i < px.length; i += 8) {
    const r = px[i] / 255, g = px[i + 1] / 255, bl = px[i + 2] / 255, mx = Math.max(r, g, bl), mn = Math.min(r, g, bl), d = mx - mn, sat = mx ? d / mx : 0;
    if (sat < 0.2 || mx < 0.15) h[24 + Math.min(3, Math.floor(mx * 4))]++;
    else { let hue = mx === r ? ((g - bl) / d) % 6 : mx === g ? (bl - r) / d + 2 : (r - g) / d + 4; hue = (hue + 6) % 6; h[Math.floor(hue / 6 * 8) * 3 + Math.min(2, Math.floor(sat * 3))]++; }
    n++;
  }
  for (let i = 0; i < 28; i++) h[i] /= n || 1;
  const r = det.emb.embed(cropC), e = r && r.embeddings && r.embeddings[0] && r.embeddings[0].floatEmbedding;
  return e ? { e: Float32Array.from(e), h } : null;
}
const sim = (a, b) => { let c = 0; for (let i = 0; i < a.e.length; i++) c += a.e[i] * b.e[i]; let hi = 0; for (let i = 0; i < 28; i++) hi += Math.min(a.h[i], b.h[i]); return 0.55 * Math.max(0, c) + 0.45 * hi; };
const encSig = (f) => { const q = new Int8Array(f.e.length); for (let i = 0; i < q.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(f.e[i] * 127))); let bin = ''; for (const x of new Uint8Array(q.buffer)) bin += String.fromCharCode(x); return { e: btoa(bin), h: Array.from(f.h, (x) => Math.round(x * 1000) / 1000) }; };
const decSig = (x) => { const bin = atob(x.e), q = new Int8Array(bin.length); for (let i = 0; i < bin.length; i++) q[i] = (bin.charCodeAt(i) << 24) >> 24; return { e: Float32Array.from(q, (v) => v / 127), h: Float32Array.from(x.h) }; };
// How alike a player's own scan samples are: a new sighting must look about as alike to count as them.
function selfSim(list) { let t = 0, k = 0; for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j += 2) { t += sim(list[i], list[j]); k++; } return k ? t / k : 0.8; }
const selfCache = {};
// Recognise the person in box b among the other players. Returns { id, name, ok }.
function recognise(b) {
  const f = fingerprint(b); if (!f) return { id: '', ok: false };
  const scores = [];
  for (const [id, list] of Object.entries(sigs)) {
    if (id === myId || !list.length || !(st && st.players.some((p) => p.id === id))) continue;
    let best = 0; for (const x of list) best = Math.max(best, sim(f, x));
    scores.push({ id, best });
  }
  scores.sort((a, b) => b.best - a.best);
  if (!scores.length) return { id: '', ok: false };
  const top = scores[0], need = Math.min(0.9, Math.max(0.55, (selfCache[top.id] ?? 0.8) - 0.1)), gap = scores[1] ? top.best - scores[1].best : 1;
  return { id: top.id, ok: top.best >= need && gap >= 0.02, score: top.best };
}
let ident = { id: '', ok: false, at: 0 };   // last recognition of the person under the crosshair
function targetNow() {
  if (fakePerson) return typeof fakeOn === 'string' ? fakeOn : '';
  return ident.ok && performance.now() - ident.at < 500 ? ident.id : '';
}

const boxEls = [];
function drawBoxes(lockOn) {
  const list = !fakePerson && performance.now() - det.at < FRESH() ? det.boxes : [], cx = innerWidth / 2, cy = innerHeight / 2;
  while (boxEls.length < list.length) { const d = document.createElement('div'); d.className = 'bx'; $('boxes').appendChild(d); boxEls.push(d); }
  boxEls.forEach((el, i) => {
    const b = list[i]; if (!b) { el.style.display = 'none'; return; }
    el.style.display = 'block'; el.style.left = b.x0 + 'px'; el.style.top = b.y0 + 'px'; el.style.width = (b.x1 - b.x0) + 'px'; el.style.height = (b.y1 - b.y0) + 'px';
    const under = cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1;
    if (!el.firstChild) el.appendChild(document.createElement('b'));
    const scans = Object.keys(sigs).length > 0;
    const known = under && ident.ok && performance.now() - ident.at < 500, enemy = known && isEnemyId(ident.id);
    el.classList.toggle('lock', under && (scans ? enemy : lockOn)); el.classList.toggle('np', under && scans && !known);
    el.firstChild.textContent = under ? (known ? nameOf(ident.id) + (enemy ? '' : ' · TEAM') : scans ? 'NOT A PLAYER' : 'TARGET') : '';
    el.firstChild.style.display = under ? '' : 'none';
  });
  $('cross').classList.toggle('on', lockOn);
}

// ================================================================== match state on this phone
let hp = 100, alive = true, deadUntil = 0, weapon = 'pulse', fireHeld = false, nextShot = 0;
const ammo = { pulse: W.pulse.mag, rail: W.rail.mag }, reloadEnd = { pulse: 0, rail: 0 };
const refill = () => { ammo.pulse = W.pulse.mag; ammo.rail = W.rail.mag; reloadEnd.pulse = reloadEnd.rail = 0; };
function canShoot() { return alive && (solo || phase === 'play'); }
function pulled() { fireHeld = true; $('fire').classList.add('on'); fire(); }
function released() { fireHeld = false; $('fire').classList.remove('on'); }
function fire() {
  const now = performance.now() / 1000, w = W[weapon];
  if (!canShoot() || now < nextShot || reloadEnd[weapon] > now) return;
  if (ammo[weapon] <= 0) { reload(); return; }
  nextShot = now + w.everyMs / 1000; ammo[weapon]--; recoil = 1; flashUntil = now + 0.05;
  weapon === 'rail' ? sfx.rail() : sfx.pew();
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  let end = 14;
  if (solo) end = shootDrones(camera.position, fwdV, w.dmg);
  else { const h = heading(); up({ type: 'fire', w: weapon, person: personInCross(), h: h === null ? undefined : Math.round(h * 10) / 10, target: targetNow() }); } // the host checks aim + receiver
  tracer(muzzle.getWorldPosition(new THREE.Vector3()), camera.position.clone().addScaledVector(fwdV, end), weapon === 'rail' ? 0xff2d6f : 0x19e6ff, weapon === 'rail' ? 0.032 : 0.018);
  if (ammo[weapon] === 0) reload();
}
function reload() { const now = performance.now() / 1000; if (reloadEnd[weapon] > now || ammo[weapon] === W[weapon].mag) return; reloadEnd[weapon] = now + W[weapon].reloadMs / 1000; sfx.reload(); }
function swap() { weapon = weapon === 'pulse' ? 'rail' : 'pulse'; swapT = 1; sfx.swap(); const c = weapon === 'rail' ? 0xff2d6f : 0x19e6ff; glowMat.color.setHex(c); }
const fireBtn = $('fire');
fireBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); pulled(); });
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => fireBtn.addEventListener(ev, released));
$('swap').addEventListener('click', swap);
$('weap').addEventListener('click', reload);
addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat) { e.preventDefault(); pulled(); } if (e.code === 'KeyQ') swap(); if (e.code === 'KeyR') reload(); });
addEventListener('keyup', (e) => { if (e.code === 'Space') released(); });

// ================================================================== HUD
let hitT = 0, toastUntil = 0, visorT = 0, shakeT = 0;
for (let i = 0; i < 10; i++) $('hpSeg').appendChild(document.createElement('i'));
function hudHp() {
  $('hpN').textContent = hp;
  const c = hp > 50 ? 'var(--ok)' : hp > 25 ? 'var(--gold)' : 'var(--red)';
  [...$('hpSeg').children].forEach((el, i) => { el.classList.toggle('off', hp <= i * 10); el.style.background = hp > i * 10 ? c : ''; });
}
function hurt() { visorT = 1; shakeT = 1; sfx.hurt(); buzz(160); }
function hitMarker(dmg) { hitT = 1; sfx.tick(); const d = $('dmgTxt'); d.textContent = '-' + dmg; d.style.transition = 'none'; d.style.opacity = 1; d.style.transform = 'translateY(0)'; requestAnimationFrame(() => { d.style.transition = 'opacity .6s, transform .6s'; d.style.opacity = 0; d.style.transform = 'translateY(-26px)'; }); }
function feed(html) { const f = $('feed'), d = document.createElement('div'); d.innerHTML = html; f.prepend(d); while (f.children.length > 4) f.lastChild.remove(); setTimeout(() => d.remove(), 6000); }
function toast(t, ms) { $('toast').textContent = t; show('toast', true); toastUntil = performance.now() + ms; }

// Radar: other players from their GPS, turned to the way I face. 40 m range.
const rc = $('radar').getContext('2d');
function drawRadar(now) {
  const S = 260, c = S / 2, g = rc; g.clearRect(0, 0, S, S);
  g.strokeStyle = 'rgba(25,230,255,.35)'; g.lineWidth = 2;
  for (const r of [40, 80, 122]) { g.beginPath(); g.arc(c, c, r, 0, 7); g.stroke(); }
  const sw = (now * 2) % (Math.PI * 2), grd = g.createConicGradient ? g.createConicGradient(sw, c, c) : null;
  if (grd) { grd.addColorStop(0, 'rgba(25,230,255,.35)'); grd.addColorStop(0.12, 'rgba(25,230,255,0)'); g.fillStyle = grd; g.beginPath(); g.arc(c, c, 124, 0, 7); g.fill(); }
  const h = heading();
  g.fillStyle = '#19e6ff'; g.beginPath(); g.moveTo(c, c - 12); g.lineTo(c - 8, c + 8); g.lineTo(c + 8, c + 8); g.fill();
  if (h !== null) { const a = -h * D2R - Math.PI / 2; g.fillStyle = '#ffd23f'; g.font = 'bold 24px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('N', c + Math.cos(a) * 108, c + Math.sin(a) * 108); }
  if (!st || solo || !geo.fix || h === null) return;
  const me = st.players.find((p) => p.id === myId);
  for (const p of st.players) {
    if (p.id === myId || !p.gps || !p.alive) continue;
    const bd = LT.bearingDist({ lat: geo.fix.lat, lon: geo.fix.lon }, { lat: p.gps[0], lon: p.gps[1] });
    const r = Math.min(118, bd.dist / 40 * 122), a = (bd.brg - h) * D2R - Math.PI / 2;
    const ally = st.mode === 'team' && me && p.team === me.team;
    g.fillStyle = ally ? '#3aa8ff' : '#ff2d6f'; g.beginPath(); g.arc(c + Math.cos(a) * r, c + Math.sin(a) * r, 10, 0, 7); g.fill();
  }
}

// ================================================================== sound & haptics
let ac = null;
function beep(f0, f1, dur, type, vol, delay = 0) {
  if (!ac) return;
  try { const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + delay; o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur); o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur); } catch (e) {}
}
const sfx = {
  pew: () => beep(2100, 380, 0.11, 'square', 0.05), rail: () => { beep(900, 90, 0.4, 'sawtooth', 0.09); beep(3000, 600, 0.15, 'sine', 0.06); },
  far: () => beep(1500, 300, 0.1, 'square', 0.015), hurt: () => beep(170, 55, 0.32, 'sawtooth', 0.13), tick: () => beep(1600, 1500, 0.05, 'sine', 0.12),
  kill: () => { beep(660, 660, 0.1, 'square', 0.07); beep(990, 990, 0.18, 'square', 0.07, 0.1); }, reload: () => { beep(300, 500, 0.08, 'square', 0.04); beep(500, 300, 0.08, 'square', 0.04, 0.5); },
  swap: () => beep(400, 900, 0.09, 'triangle', 0.06), go: () => beep(440, 880, 0.35, 'sawtooth', 0.08), boom: () => beep(220, 35, 0.5, 'sawtooth', 0.15),
};
const buzz = (ms) => { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) {} };

// ================================================================== entering / leaving the match view
function attachCam() {
  const v = $('cam');
  if (stream && v.srcObject !== stream) { v.srcObject = stream; v.play().catch(() => {}); }
  show('cam', !!stream);
  document.body.style.background = stream ? '#000' : '#0b0d14';
}
function beginMatch() {
  try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume && ac.resume(); } catch (e) {}
  try { navigator.wakeLock && navigator.wakeLock.request('screen').catch(() => {}); } catch (e) {}
  attachCam(); show('gl', true); show('hud', true);
  hudHp();
  if (!solo) loadDetector();
  if (scanning) endScan(false);
  setTimeout(() => { if (usingDrag && !solo) toast('No motion sensor: hits still count, the radar needs the compass', 2500); else if (usingDrag) toast('No motion sensor: drag the screen to aim', 2500); }, 1500);
}
function endMatchView() { show('hud', false); show('gl', false); show('cam', false); released(); }

// ================================================================== solo: drones & boss
const drones = [], sparks = [];
let downs = 0, wave = 1, nextDroneAt = 0, bossAlive = false, bossAt = 8;
function makeDrone(now, boss) {
  const g = new THREE.Group(), sc = boss ? 2.4 : 1;
  const bodyMat = mat(boss ? 0x3a0a14 : 0x262c3a); bodyMat.emissive = new THREE.Color(0);
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 18, 12), bodyMat); body.scale.set(1.3, 0.55, 1.3); g.add(body);
  for (const r of [Math.PI / 4, -Math.PI / 4]) { const a = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.02, 0.035), polymer); a.rotation.y = r; g.add(a); }
  const rotors = [];
  for (const [x, z] of [[0.22, 0.22], [-0.22, 0.22], [0.22, -0.22], [-0.22, -0.22]]) { const r = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.006, 18), new THREE.MeshBasicMaterial({ color: boss ? 0xff6b8a : 0x9fe8ff, transparent: true, opacity: 0.45 })); r.position.set(x, 0.04, z); g.add(r); rotors.push(r); }
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 8), new THREE.MeshBasicMaterial({ color: 0xff2a3a })); eye.position.set(0, -0.03, 0.18); g.add(eye);
  const lc = document.createElement('canvas'); lc.width = 128; lc.height = 20;
  const bar = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(lc), depthTest: false })); bar.scale.set(0.42, 0.066, 1); bar.position.set(0, 0.3, 0); g.add(bar);
  g.scale.setScalar(sc);
  const max = boss ? 400 : 60 + wave * 10;
  const d = { g, bodyMat, rotors, eye, lc, bar, boss, hp: max, max, r: 0.34 * sc, target: new THREE.Vector3(), nextMove: 0, nextShot: now + 2 + Math.random() * 2, phase: Math.random() * 10, flashUntil: 0 };
  placeDrone(d, true); g.position.copy(d.target).add(new THREE.Vector3(0, 2, 0)); drawBar(d); scene.add(g);
  if (boss) { bossAlive = true; toast('⚠ BOSS INCOMING', 1800); sfx.go(); buzz([100, 60, 100]); }
  return d;
}
function drawBar(d) { const x = d.lc.getContext('2d'); x.clearRect(0, 0, 128, 20); x.fillStyle = 'rgba(0,0,0,.6)'; x.fillRect(0, 0, 128, 20); x.fillStyle = d.boss ? '#ff2d6f' : d.hp / d.max > 0.5 ? '#3ddc78' : '#ffd23f'; x.fillRect(3, 3, 122 * Math.max(0, d.hp) / d.max, 14); d.bar.material.map.needsUpdate = true; }
function placeDrone(d, front) {
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const look = Math.atan2(fwdV.x, fwdV.z), cur = Math.atan2(d.g.position.x, d.g.position.z);
  const ang = (front || !d.g.position.lengthSq() ? look : cur) + (Math.random() - 0.5) * (front ? 2.2 : 1.4);
  const dist = d.boss ? 7 + Math.random() * 3 : 3.5 + Math.random() * 4;
  d.target.set(Math.sin(ang) * dist, -0.2 + Math.random() * 1.6, Math.cos(ang) * dist);
}
function explode(pos, n, big) {
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(big ? 0.1 : 0.05, big ? 0.1 : 0.05, big ? 0.1 : 0.05), new THREE.MeshBasicMaterial({ color: i % 2 ? 0xffb020 : 0xff2d6f, transparent: true, blending: THREE.AdditiveBlending }));
    m.position.copy(pos); scene.add(m); sparks.push({ m, v: new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.9, Math.random() - 0.5).multiplyScalar(big ? 8 : 5), born: performance.now() / 1000 });
  }
  sfx.boom();
}
function shootDrones(o, dir, dmg) {
  let best = null, bt = 30;
  for (const d of drones) {
    const c = d.g.position.clone().sub(o), t = c.dot(dir);
    if (t < 0.3 || t > bt) continue;
    const tol = d.r + t * 0.035; // the drone's size plus ~2 degrees of aim assist
    if (c.addScaledVector(dir, -t).lengthSq() <= tol * tol) { best = d; bt = t; }
  }
  if (!best) return 14;
  best.hp -= dmg; best.flashUntil = performance.now() / 1000 + 0.1; hitMarker(dmg);
  if (best.hp <= 0) {
    explode(best.g.position, best.boss ? 40 : 16, best.boss); scene.remove(best.g); drones.splice(drones.indexOf(best), 1);
    downs++; buzz(best.boss ? [80, 40, 160] : 40);
    if (best.boss) { bossAlive = false; wave++; bossAt = downs + 8; toast(`BOSS DOWN! Wave ${wave}`, 1800); hp = 100; hudHp(); sfx.kill(); }
    else feed(`Drone down (${downs})`);
    nextDroneAt = performance.now() / 1000 + 1.2;
  } else drawBar(best);
  return bt;
}
function playerHit(dmg) { if (!alive) return; hp = Math.max(0, hp - dmg); hudHp(); hurt(); if (hp === 0) { alive = false; released(); show('dead', true); $('deadBy').textContent = 'by a drone'; deadUntil = performance.now() / 1000 + 5; } }
function tickDrones(now, dt) {
  if (!alive && now >= deadUntil) { alive = true; hp = 100; hudHp(); refill(); show('dead', false); toast('Back in!', 900); }
  const bossDue = downs >= bossAt, want = Math.min(5, 1 + wave + Math.floor((bossAt - downs) < 4 ? 1 : 0));
  if (alive && bossDue && !bossAlive && !drones.length && now >= nextDroneAt) { drones.push(makeDrone(now, true)); nextDroneAt = now + 2; }
  else if (alive && !bossDue && drones.length < want && now >= nextDroneAt) { drones.push(makeDrone(now, false)); nextDroneAt = now + 1.1; }
  const k = 1 - Math.exp(-1.3 * dt);
  for (const d of drones) {
    if (now >= d.nextMove) { placeDrone(d, false); d.nextMove = now + (d.boss ? 3 : 2) + Math.random() * 2; }
    d.g.position.lerp(d.target, k); d.g.position.y += Math.sin(now * 2.2 + d.phase) * 0.004; d.g.lookAt(camera.position);
    for (const r of d.rotors) r.rotation.y += dt * 40;
    d.eye.scale.setScalar(now > d.nextShot - 0.45 ? 1.9 + Math.sin(now * 40) * 0.3 : 1);
    d.bodyMat.emissive.setHex(now < d.flashUntil ? 0xffffff : 0x000000);
    if (now >= d.nextShot) {
      d.nextShot = now + (d.boss ? 1.1 : (1.8 + Math.random() * 1.8) / (1 + wave * 0.12));
      if (!alive) continue;
      const from = d.eye.getWorldPosition(new THREE.Vector3()), dist = from.distanceTo(camera.position);
      const hit = Math.random() < (d.boss ? 0.5 : Math.max(0.15, Math.min(0.45, 0.5 - dist * 0.04)));
      const to = camera.position.clone().add(new THREE.Vector3(0, -0.25, 0));
      if (!hit) to.add(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(0.8 + Math.random() * 0.6));
      tracer(from, to, 0xff2a3a, d.boss ? 0.05 : 0.02); sfx.far();
      if (hit) playerHit(d.boss ? 15 : 8);
    }
  }
  $('scoreBar').innerHTML = `<span style="color:var(--mg)">${downs}</span><small>drones<br>wave ${wave}</small><span style="color:var(--gold)">${bossAlive ? 'BOSS' : Math.max(0, bossAt - downs)}</span>`;
}
$('mSolo').addEventListener('click', () => {
  saveName(); solo = true; phase = 'play';
  show('sMenu', false); show('sPerm', false); show('exit', true);
  $('radar').style.opacity = 0.6;
  beginMatch(); toast('Drones incoming! Hold FIRE', 1800);
});

// ================================================================== loop
function resize() {
  renderer.setSize(innerWidth, innerHeight); // also sets the CSS size, so the 3D layer lines up with the screen
  camera.aspect = innerWidth / innerHeight;
  camera.fov = innerHeight > innerWidth ? 64 : 42; // roughly a phone's back camera
  camera.updateProjectionMatrix();
  const portrait = innerHeight > innerWidth;
  GUNPOS.set(portrait ? 0.055 : 0.13, portrait ? -0.115 : -0.1, portrait ? -0.3 : -0.27);
}
addEventListener('resize', resize); resize();
let lastT = performance.now();
renderer.setAnimationLoop(() => {
  const nowMs = performance.now(), now = nowMs / 1000, dt = Math.min(0.05, (nowMs - lastT) / 1000); lastT = nowMs;
  const inMatch = solo || phase === 'play' || phase === 'countdown';
  if (scanning) { if (det.ready && nowMs - det.last > 100) { det.last = nowMs; runDetection(); } scanTick(nowMs); return; }
  if (!inMatch) return;
  aim();
  if (det.ready && nowMs - det.last > 100) { det.last = nowMs; runDetection(); }
  if (fireHeld && W[weapon].auto) fire();
  for (const w of ['pulse', 'rail']) if (reloadEnd[w] && reloadEnd[w] <= now) { reloadEnd[w] = 0; ammo[w] = W[w].mag; }
  if (solo) tickDrones(now, dt);
  if (!solo && !alive) $('deadT').textContent = `Back in ${Math.max(0, Math.ceil(deadUntil - now))}`;
  if (solo && !alive) $('deadT').textContent = `Back in ${Math.max(0, Math.ceil(deadUntil - now))}`;
  // HUD
  if (!solo && phase === 'play' && !fakePerson && det.emb && nowMs - ident.at > 150) {
    const b = boxAtCross();
    if (b) { const r = recognise(b); ident = { id: r.id, ok: r.ok, at: nowMs }; } else ident = { id: '', ok: false, at: nowMs };
  }
  const tgt = !solo && phase === 'play' ? targetNow() : '';
  const anyScans = Object.keys(sigs).length > 0;
  const lock = !solo && phase === 'play' && (tgt ? isEnemyId(tgt) : !anyScans && personInCross());
  drawBoxes(lock);
  const w = W[weapon], rl = reloadEnd[weapon] > now;
  $('wName').textContent = w.name + (rl ? ' · reloading' : '');
  $('ammo').innerHTML = `${ammo[weapon]} <small>/ ${w.mag}</small>`;
  $('ammoBar').firstChild.style.width = (rl ? 100 * (1 - (reloadEnd[weapon] - now) / (w.reloadMs / 1000)) : 100 * ammo[weapon] / w.mag) + '%';
  let s = '';
  if (!solo && phase === 'play') {
    if (!fakePerson && !det.ready) s = det.loading ? 'Loading the target scanner…' : 'Target scanner off';
    else if (anyScans && personInCross() && !tgt) s = 'Not a scanned player: no damage';
    else if (!isHost && st && Date.now() - (st.s - offset) > 5000) s = 'Lost the host…';
    else if (nowMs < missUntil) s = missMsg;
  }
  $('status').textContent = s;
  drawRadar(now);
  // blaster and effects
  recoil = Math.max(0, recoil - dt * (weapon === 'rail' ? 4 : 9)); swapT = Math.max(0, swapT - dt * 3);
  const rlk = rl ? Math.sin((1 - (reloadEnd[weapon] - now) / (w.reloadMs / 1000)) * Math.PI) : 0;
  const sway = Math.sin(now * 1.6) * 0.004;
  gun.position.set(GUNPOS.x + sway, GUNPOS.y - 0.07 * rlk - 0.12 * swapT + Math.cos(now * 1.3) * 0.003, GUNPOS.z + (weapon === 'rail' ? 0.05 : 0.03) * recoil);
  gun.rotation.set(0.03 + (weapon === 'rail' ? 0.22 : 0.1) * recoil - 0.5 * rlk, 0.07, 0.25 * rlk);
  gun.visible = alive;
  flashM.visible = now < flashUntil; flashL.intensity = now < flashUntil ? 2.5 : 0; if (flashM.visible) flashM.rotation.z = Math.random() * 6;
  for (let i = tracers.length - 1; i >= 0; i--) { const t = tracers[i], age = now - t.born; t.m.material.opacity = 1 - age / 0.16; if (age > 0.16) { scene.remove(t.m); t.m.geometry.dispose(); t.m.material.dispose(); tracers.splice(i, 1); } }
  for (let i = sparks.length - 1; i >= 0; i--) { const p = sparks[i], age = now - p.born; p.v.y -= 9.8 * dt; p.m.position.addScaledVector(p.v, dt); p.m.material.opacity = Math.max(0, 1 - age / 0.8); if (age > 0.8) { scene.remove(p.m); sparks.splice(i, 1); } }
  hitT = Math.max(0, hitT - dt * 4); $('hit').style.opacity = hitT;
  visorT = Math.max(0, visorT - dt * 1.8); $('visor').style.opacity = visorT;
  shakeT = Math.max(0, shakeT - dt * 4);
  $('hud').style.transform = shakeT ? `translate(${(Math.random() - 0.5) * 12 * shakeT}px,${(Math.random() - 0.5) * 12 * shakeT}px)` : '';
  if (toastUntil && nowMs > toastUntil) { show('toast', false); toastUntil = 0; }
  renderer.render(scene, camera);
});

// test hook (used only by automated checks)
window.__lt = { scanner() { return { ready: det.ready, emb: !!det.emb, engine: det.engine, ms: Math.round(LTV.state.ms), err: LTV.state.error }; }, loadEmb() { loadEmbedder(); }, load() { loadDetector(); }, fpImage(img, x, y, w, h) { cropX.drawImage(img, x, y, w, h, 0, 0, 96, 192); return fpFromCrop(); }, sim, detectImage(img) { return LTV.state.ready ? LTV.detectImage(img) : det.model && det.model.detectForVideo(img, performance.now() + Math.random()); }, set person(v) { fakeOn = v; }, get myId() { return myId; }, fakeScan(id) { if (fakePerson) up({ type: 'scan', target: id, s: [{ e: 'AAAA', h: new Array(28).fill(0) }] }); }, get state() { return { phase, hp, alive, weapon, ammo: { ...ammo }, welcomed, isHost, solo, downs, wave, drones: drones.length, boss: bossAlive, players: st ? st.players.map((p) => ({ n: p.name, hp: p.hp, k: p.kills, alive: p.alive, team: p.team })) : [] }; }, aim(y, p) { dragYaw = y; dragPitch = p; }, dronesAt() { return drones.map((d) => d.g.position.toArray()); } };
})();
