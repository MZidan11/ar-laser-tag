// AR Laser Tag – web version for phones.
// Android Chrome: WebXR AR (walk around, position tracked).
// iPhone / other: camera view + tilt to aim, standing at a chosen spot.
// Phones talk through a public MQTT relay; the phone that hosts runs the game rules (game.js).
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const EYE = 1.45;
const TEAM = { red: 0xff3b4e, blue: 0x3aa8ff, '': 0xdddddd };
const colOf = (t) => (t === 'red' ? '#ff3b4e' : t === 'blue' ? '#3aa8ff' : '#dddddd');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rand = (n = 8) => Math.random().toString(36).slice(2, 2 + n);
const myId = rand(10);
const show = (id, on) => $(id).classList.toggle('hide', !on);

// ------------------------------------------------------------------ relay (public MQTT over secure WebSocket)
const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081'];
class Relay {
  constructor(room) { this.room = room; this.handlers = {}; }
  topic(ch) { return `arlasertag/v1/${this.room}/${ch}`; }
  async connect() {
    if (params.has('local')) { // same-device testing across tabs
      this.bc = new BroadcastChannel('arlt-' + this.room);
      this.bc.onmessage = (e) => this.deliver(e.data.ch, e.data.m);
      this.name = 'local test channel';
      return;
    }
    if (!window.mqtt) throw new Error('The network library did not load. Check the internet connection and reload.');
    for (const url of BROKERS) {
      try { await this.tryBroker(url); this.name = url.split('/')[2].split(':')[0]; return; } catch (e) { /* next */ }
    }
    throw new Error('Could not reach the game relay. Check the internet connection and try again.');
  }
  tryBroker(url) {
    return new Promise((resolve, reject) => {
      const c = mqtt.connect(url, { clientId: 'arlt_' + myId + rand(4), clean: true, connectTimeout: 6000, reconnectPeriod: 2000, keepalive: 20 });
      const timer = setTimeout(() => { try { c.end(true); } catch (e) {} reject(new Error('timeout')); }, 7000);
      c.on('connect', () => { clearTimeout(timer); this.c = c; c.subscribe(this.topic('#')); resolve(); });
      c.on('message', (topic, payload) => {
        let m; try { m = JSON.parse(payload.toString()); } catch (e) { return; }
        this.deliver(topic.slice(topic.lastIndexOf('/') + 1), m);
      });
      c.on('error', () => {});
    });
  }
  pub(ch, m) {
    if (this.bc) this.bc.postMessage({ ch, m });
    else if (this.c && this.c.connected) this.c.publish(this.topic(ch), JSON.stringify(m), { qos: 0 });
  }
  on(ch, fn) { this.handlers[ch] = fn; }
  deliver(ch, m) { const f = this.handlers[ch]; if (f && m && typeof m === 'object') f(m); }
  close() { try { this.c && this.c.end(true); } catch (e) {} try { this.bc && this.bc.close(); } catch (e) {} }
}

// ------------------------------------------------------------------ session state
let relay = null, room = '', isHost = false, game = null, hostTag = '';
let welcomeAt = 0, offset = 0, welcomed = false, lastState = 0, pingMs = 0;
const clock = [];
const serverNow = () => Date.now() + offset;
let rules = { maxHp: 100, magSize: 12, reloadMs: 2000, fireIntervalMs: 250, respawnMs: 8000 };
let myName = 'Player', myTeam = 'red', mode = 'cam', previewChecked = false;
let playing = false, calibrated = false, alive = true, hp = 100, ammo = 12, reloadEnd = 0, nextShot = 0;
let players = [], names = {};

function up(msg) {
  if (isHost) game.handle(myId, msg);
  else if (relay) relay.pub('up', Object.assign({ from: myId }, msg));
}

function startHosting() {
  isHost = true; hostTag = rand(6); offset = 0;
  game = new LT.Game((msg, to) => {
    const m = Object.assign({}, msg, { h: hostTag });
    if (to) m.to = to;
    onDown(m, true);
    relay.pub('down', m);
  });
  relay.on('up', (m) => { if (typeof m.from === 'string' && m.from !== myId && m.from.length < 40) game.handle(m.from, m); });
  setInterval(() => game.tick(), 100);
}

function onDown(m, local) {
  if (!local && isHost && m.h === hostTag) return; // my own echo
  if (m.to && m.to !== myId) return;
  switch (m.type) {
    case 'welcome':
      welcomed = true; welcomeAt = Date.now();
      rules = { maxHp: m.maxHp, magSize: m.magSize, reloadMs: m.reloadMs, fireIntervalMs: m.fireIntervalMs, respawnMs: m.respawnMs };
      if (!isHost && !clock.length) offset = m.serverTime - Date.now();
      $('startBtn').disabled = false;
      $('netNote').textContent = isHost ? `You are hosting · relay: ${relay.name}` : `Connected to the host · relay: ${relay.name}`;
      break;
    case 'pong': {
      const now = Date.now(), rtt = now - m.c;
      if (rtt < 0 || rtt > 10000) break;
      clock.push([rtt, m.s - (m.c + rtt / 2)]); if (clock.length > 10) clock.shift();
      let best = clock[0]; for (const c of clock) if (c[0] < best[0]) best = c;
      offset = best[1]; pingMs = rtt;
      break;
    }
    case 'state': onState(m); break;
    case 'shot': onShot(m); break;
    case 'hit':
      if (m.target === myId) { hp = m.hp; hudHp(); flash(); sfx.hurt(); buzz(150); }
      if (m.shooter === myId) { hitT = 1; sfx.tick(); }
      views.has(m.target) && (views.get(m.target).flashUntil = performance.now() / 1000 + 0.15);
      break;
    case 'eliminated':
      feed(`<b style="color:${colOf(teamOf(m.by))}">${esc(nameOf(m.by))}</b> eliminated <b style="color:${colOf(teamOf(m.target))}">${esc(nameOf(m.target))}</b>`);
      if (m.target === myId) { alive = false; fireHeld = false; $('fire').classList.remove('on'); show('dead', true); $('deadBy').textContent = 'by ' + nameOf(m.by); deadUntil = performance.now() / 1000 + m.respawnMs / 1000; buzz([200, 80, 200]); }
      break;
    case 'respawn':
      if (m.id === myId) { alive = true; hp = m.hp; ammo = rules.magSize; reloadEnd = 0; hudHp(); show('dead', false); }
      break;
    case 'ammo':
      if (m.to === myId || isHost) { ammo = m.ammo; if (m.reloading) reloadEnd = Math.max(reloadEnd, performance.now() / 1000 + (m.reloadMs || rules.reloadMs) / 1000); else reloadEnd = 0; }
      break;
    case 'joined': names[m.id] = { name: m.name, team: m.team }; if (m.id !== myId && playing) feed(`${esc(m.name)} joined`); break;
    case 'left': feed(`${esc(nameOf(m.id))} left`); removeView(m.id); break;
  }
}
const nameOf = (id) => (names[id] ? names[id].name : 'Player');
const teamOf = (id) => (names[id] ? names[id].team : '');

function onState(m) {
  lastState = Date.now();
  players = Array.isArray(m.players) ? m.players : [];
  const seen = new Set();
  let red = 0, blue = 0;
  for (const p of players) {
    if (typeof p.id !== 'string') continue;
    names[p.id] = { name: p.name, team: p.team };
    if (p.team === 'red') red += p.kills; else if (p.team === 'blue') blue += p.kills;
    if (p.id === myId) { if (hp !== p.hp) { hp = p.hp; hudHp(); } alive = p.alive; continue; }
    if (!p.tracked) continue;
    seen.add(p.id);
    updateView(p);
  }
  for (const id of [...views.keys()]) if (!seen.has(id)) removeView(id);
  // the host dropped me (e.g. phone was locked): say hello again
  if (welcomed && Date.now() - welcomeAt > 3000 && !players.some((p) => p.id === myId)) welcomed = false;
  $('sR').textContent = red; $('sB').textContent = blue;
  $('board').innerHTML = [...players].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths).map((p) =>
    `<div class="${p.id === myId ? 'me' : ''} ${p.alive ? '' : 'out'}"><span style="color:${colOf(p.team)}">${esc(p.name)}${p.mode === 'cam' ? ' ⌖' : ''}</span><span>${p.kills} / ${p.deaths}</span></div>`).join('');
}

// ------------------------------------------------------------------ 3D scene
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);
renderer.xr.enabled = true;
document.body.insertBefore(renderer.domElement, $('hud'));
renderer.domElement.classList.add('hide');
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, 1, 0.05, 100);
scene.add(camera);
scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 1.1));
const dl = new THREE.DirectionalLight(0xffffff, 0.6); dl.position.set(2, 6, 3); scene.add(dl);

// Everything measured in the shared (start-pad) frame lives in `world`;
// its transform maps shared space onto this phone's own AR space.
const world = new THREE.Group(); scene.add(world);
let calib = { x: 0, z: 0, yaw: 0 };
function setCalib(c) { calib = c; world.position.set(c.x, 0, c.z); world.rotation.set(0, c.yaw, 0); world.updateMatrixWorld(true); }

// Start pad marker at the shared origin (should sit on the real pad)
(() => {
  const m = new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.85, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.38, 40), m); ring.rotation.x = -Math.PI / 2; ring.position.y = 0.01; world.add(ring);
  const arrow = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.25, 3), m); arrow.rotation.x = -Math.PI / 2; arrow.position.set(0, 0.02, -0.55); world.add(arrow);
})();
const grid = new THREE.GridHelper(30, 30, 0x334, 0x223); grid.visible = false; world.add(grid);

// Rifle on the camera
const rifle = new THREE.Group(); camera.add(rifle);
const part = (s, p, c) => { const x = new THREE.Mesh(new THREE.BoxGeometry(...s), new THREE.MeshLambertMaterial({ color: c })); x.position.set(...p); rifle.add(x); return x; };
part([0.05, 0.065, 0.34], [0, 0, -0.05], 0x1d212b); part([0.045, 0.075, 0.16], [0, -0.005, 0.17], 0x3a4050);
part([0.04, 0.08, 0.045], [0, -0.065, 0.03], 0x1d212b); part([0.035, 0.065, 0.055], [0, -0.06, -0.08], 0x3a4050);
part([0.03, 0.035, 0.11], [0, 0.05, -0.02], 0x1d212b); part([0.024, 0.024, 0.16], [0, 0.01, -0.29], 0x3a4050);
const rglow = new THREE.Mesh(new THREE.BoxGeometry(0.004, 0.01, 0.3), new THREE.MeshBasicMaterial({ color: TEAM.red })); rglow.position.set(0.027, 0.01, -0.05); rifle.add(rglow);
const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.01, -0.38); rifle.add(muzzle);
const mflash = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff9aa2 })); muzzle.add(mflash); mflash.visible = false;
const RIFLE = new THREE.Vector3(0.12, -0.15, -0.34); rifle.position.copy(RIFLE);
let recoil = 0, flashUntil = 0;

// Other players: hitbox capsule, marker and name/HP label, in shared space
const views = new Map();
let showHB = true;
const C = LT.CFG;
function labelDraw(v) {
  const g = v.lc.getContext('2d'); g.clearRect(0, 0, 256, 80);
  g.fillStyle = 'rgba(8,10,16,.75)'; g.fillRect(8, 4, 240, 72);
  g.fillStyle = '#fff'; g.font = 'bold 26px sans-serif'; g.textAlign = 'center'; g.fillText(v.name, 128, 34);
  g.fillStyle = 'rgba(255,255,255,.2)'; g.fillRect(28, 48, 200, 14);
  g.fillStyle = v.hp > 50 ? '#3ddc78' : v.hp > 25 ? '#f0b429' : '#ff3b4e'; g.fillRect(28, 48, 200 * v.hp / rules.maxHp, 14);
  v.label.material.map.needsUpdate = true;
}
function updateView(p) {
  let v = views.get(p.id);
  if (!v) {
    const col = TEAM[p.team] || TEAM[''];
    const g = new THREE.Group();
    const hbMat = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.22, depthWrite: false });
    const hb = new THREE.Mesh(new THREE.CapsuleGeometry(C.bodyRadius, C.bodyBelowPhone + C.bodyAbovePhone - 2 * C.bodyRadius, 4, 12), hbMat);
    hb.position.set(0, -(C.bodyBelowPhone - C.bodyAbovePhone) / 2, C.bodyBehindPhone); g.add(hb);
    const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.09), new THREE.MeshBasicMaterial({ color: col })); gem.position.set(0, C.bodyAbovePhone + 0.2, C.bodyBehindPhone); g.add(gem);
    const lc = document.createElement('canvas'); lc.width = 256; lc.height = 80;
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(lc), depthTest: false }));
    label.scale.set(0.8, 0.25, 1); label.position.set(0, C.bodyAbovePhone + 0.45, C.bodyBehindPhone); g.add(label);
    world.add(g);
    v = { g, hb, hbMat, gem, lc, label, name: '', hp: -1, pos: new THREE.Vector3(...p.p), yaw: p.yaw, tp: new THREE.Vector3(), tyaw: 0, flashUntil: 0, alive: true, col };
    views.set(p.id, v);
  }
  v.tp.set(p.p[0], p.p[1], p.p[2]); v.tyaw = p.yaw; v.alive = p.alive;
  if (v.name !== p.name || v.hp !== p.hp) { v.name = p.name; v.hp = p.hp; labelDraw(v); }
}
function removeView(id) { const v = views.get(id); if (v) { world.remove(v.g); views.delete(id); } }

// Laser tracers (scene coordinates)
const tracers = [];
function tracer(from, to, color) {
  const len = from.distanceTo(to); if (len < 0.05) return;
  const m = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, len), new THREE.MeshBasicMaterial({ color, transparent: true }));
  m.position.copy(from).add(to).multiplyScalar(0.5); m.lookAt(to); scene.add(m); tracers.push({ m, born: performance.now() / 1000 });
}
function onShot(m) {
  if (m.shooter === myId || !calibrated || !Array.isArray(m.o) || !Array.isArray(m.d)) return;
  const o = new THREE.Vector3(...m.o), d = new THREE.Vector3(...m.d).normalize();
  const len = m.hit ? m.len : C.maxRange;
  const a = world.localToWorld(o.clone().addScaledVector(d, 0.4)), b = world.localToWorld(o.clone().addScaledVector(d, Math.max(0.5, len)));
  tracer(a, b, TEAM[teamOf(m.shooter)] || 0xffffff);
  if (camera.position.distanceTo(a) < 15) sfx.far();
}

// ------------------------------------------------------------------ sound & haptics
let ac = null;
function beep(f0, f1, dur, type, vol) {
  if (!ac) return;
  try { const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime; o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur); o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur); } catch (e) {}
}
const sfx = { pew: () => beep(1900, 300, 0.14, 'square', 0.06), far: () => beep(1400, 260, 0.12, 'square', 0.02), hurt: () => beep(160, 60, 0.3, 'sawtooth', 0.12), tick: () => beep(1500, 1400, 0.05, 'sine', 0.12), empty: () => beep(300, 290, 0.05, 'square', 0.05) };
const buzz = (ms) => { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) {} };

// ------------------------------------------------------------------ pose
const fwdV = new THREE.Vector3(), tmp = new THREE.Vector3();
let dragYaw = 0, dragPitch = 0, devQ = null, yawOffset = 0, gotOrientation = false;
let xrStartedAt = 0, spot = { f: 3, r: 0 };
const zee = new THREE.Vector3(0, 0, 1), eul = new THREE.Euler(), q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
const qYaw = new THREE.Quaternion(), UP = new THREE.Vector3(0, 1, 0);
addEventListener('deviceorientation', (e) => {
  if (e.alpha == null) return;
  gotOrientation = true;
  const d2r = Math.PI / 180, orient = ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * d2r;
  eul.set(e.beta * d2r, e.alpha * d2r, -e.gamma * d2r, 'YXZ');
  devQ = devQ || new THREE.Quaternion();
  devQ.setFromEuler(eul).multiply(q1).multiply(q0.setFromAxisAngle(zee, -orient));
});
const yawOfQ = (q) => { fwdV.set(0, 0, -1).applyQuaternion(q); return Math.atan2(-fwdV.x, -fwdV.z); };

function updatePose(frame) {
  if (mode === 'xr') {
    const ref = renderer.xr.getReferenceSpace();
    const pose = frame && ref && frame.getViewerPose(ref);
    if (!pose) return false;
    const p = pose.transform.position, o = pose.transform.orientation;
    camera.position.set(p.x, p.y, p.z); camera.quaternion.set(o.x, o.y, o.z, o.w);
    if (!calibrated && performance.now() - xrStartedAt > 2000) calibrateXR();
  } else {
    camera.position.set(spot.r, EYE, -spot.f);
    if (devQ && mode === 'cam') { qYaw.setFromAxisAngle(UP, yawOffset); camera.quaternion.copy(qYaw).multiply(devQ); }
    else camera.quaternion.setFromEuler(eul.set(dragPitch, dragYaw, 0, 'YXZ'));
  }
  camera.updateMatrixWorld(true);
  return true;
}
function calibrateXR() {
  // You stand on the pad; the phone is held ~0.25 m in front of you.
  const yaw = yawOfQ(camera.quaternion);
  setCalib({ x: camera.position.x + Math.sin(yaw) * 0.25, z: camera.position.z + Math.cos(yaw) * 0.25, yaw });
  calibrated = true;
  toast('Calibrated. Go!', 1500);
}
function realign() {
  if (mode === 'xr') { calibrateXR(); return; }
  if (mode === 'cam' && devQ) { yawOffset = -yawOfQ(devQ); toast('Aligned to the pad direction', 1500); return; }
  dragYaw = 0; dragPitch = 0;
}
function sharedPose() {
  const p = world.worldToLocal(tmp.copy(camera.position));
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const yaw = Math.atan2(-fwdV.x, -fwdV.z) - calib.yaw;
  const c = Math.cos(-calib.yaw), s = Math.sin(-calib.yaw);
  const d = [fwdV.x * c + fwdV.z * s, fwdV.y, -fwdV.x * s + fwdV.z * c];
  return { p: [p.x, p.y, p.z], yaw, d };
}

// ------------------------------------------------------------------ shooting
let fireHeld = false;
function fire() {
  const now = performance.now() / 1000;
  if (!playing || !alive || !calibrated || !welcomed || reloadEnd > now || now < nextShot) return;
  if (ammo <= 0) { sfx.empty(); doReload(false); nextShot = now + 0.3; return; }
  nextShot = now + rules.fireIntervalMs / 1000; ammo--; recoil = 1; flashUntil = now + 0.05; sfx.pew();
  const s = sharedPose();
  up({ type: 'fire', t: serverNow(), o: s.p, d: s.d });
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  tracer(muzzle.getWorldPosition(new THREE.Vector3()), camera.position.clone().addScaledVector(fwdV, C.maxRange), TEAM[myTeam]);
  if (ammo === 0) doReload(false);
}
function doReload(tell) {
  const now = performance.now() / 1000;
  if (!alive || reloadEnd > now || ammo === rules.magSize) return;
  reloadEnd = now + rules.reloadMs / 1000;
  if (tell) up({ type: 'reload' });
}

// ------------------------------------------------------------------ HUD
let hitT = 0, deadUntil = 0, toastUntil = 0;
function hudHp() { $('hpN').textContent = hp; const f = $('hpF'); f.style.width = (100 * hp / rules.maxHp) + '%'; f.style.background = hp > 50 ? '#3ddc78' : hp > 25 ? '#f0b429' : '#ff3b4e'; }
function feed(html) { const f = $('feed'), d = document.createElement('div'); d.innerHTML = html; f.prepend(d); while (f.children.length > 4) f.lastChild.remove(); setTimeout(() => d.remove(), 6000); }
function flash() { const f = $('flash'); f.style.transition = 'none'; f.style.opacity = 1; requestAnimationFrame(() => { f.style.transition = 'opacity .6s'; f.style.opacity = 0; }); }
function toast(t, ms) { $('toast').textContent = t; show('toast', true); toastUntil = performance.now() + ms; }

// ------------------------------------------------------------------ input
const fireBtn = $('fire');
fireBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); fireHeld = true; fireBtn.classList.add('on'); fire(); });
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => fireBtn.addEventListener(ev, () => { fireHeld = false; fireBtn.classList.remove('on'); }));
$('reload').addEventListener('pointerdown', (e) => { e.preventDefault(); doReload(true); });
$('realign').addEventListener('click', realign);
$('hbx').addEventListener('click', () => { showHB = !showHB; $('hbx').textContent = 'Hitboxes: ' + (showHB ? 'on' : 'off'); });
$('exit').addEventListener('click', leave);
// Taps on HUD buttons must not also count as an AR "select" (which fires)
document.querySelectorAll('#hud button').forEach((b) => b.addEventListener('beforexrselect', (e) => e.preventDefault()));
addEventListener('keydown', (e) => { if (!playing) return; if (e.code === 'Space') { fireHeld = true; e.preventDefault(); } if (e.code === 'KeyR') doReload(true); });
addEventListener('keyup', (e) => { if (e.code === 'Space') fireHeld = false; });
// Drag to aim (preview, or camera mode without motion sensors); tap to fire in camera mode
let drag = null;
renderer.domElement.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false }; });
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
  if (!(mode === 'cam' && devQ)) { dragYaw -= dx * 0.005; dragPitch = Math.max(-1.3, Math.min(1.3, dragPitch - dy * 0.005)); }
  drag.x = e.clientX; drag.y = e.clientY;
});
renderer.domElement.addEventListener('pointerup', () => { if (drag && !drag.moved && mode === 'cam') fire(); drag = null; });

// ------------------------------------------------------------------ lobby & setup
let pickTeam = 'red';
try { const s = JSON.parse(localStorage.getItem('arlt') || '{}'); if (s.name) $('name').value = s.name; if (s.team) pickTeam = s.team; } catch (e) {}
const setTeam = (t) => { pickTeam = t; $('tRed').setAttribute('aria-pressed', String(t === 'red')); $('tBlue').setAttribute('aria-pressed', String(t === 'blue')); };
setTeam(pickTeam);
$('tRed').addEventListener('click', () => setTeam('red'));
$('tBlue').addEventListener('click', () => setTeam('blue'));
if (params.get('room')) $('room').value = params.get('room').toUpperCase().slice(0, 4);

let xrSupported = false;
function modeNote() {
  previewChecked = $('preview').checked;
  mode = previewChecked ? 'preview' : xrSupported ? 'xr' : 'cam';
  $('modeNote').textContent = mode === 'xr' ? 'This phone: full AR – walk around freely.'
    : mode === 'cam' ? 'This phone: camera view, tilt to aim. No walking tracking (iPhone and some Androids).'
    : 'Preview mode: no camera, drag to aim.';
}
$('preview').addEventListener('change', modeNote);
if (navigator.xr && navigator.xr.isSessionSupported) navigator.xr.isSessionSupported('immersive-ar').then((ok) => { xrSupported = ok; modeNote(); }).catch(modeNote);
modeNote();

async function enterRoom(code, host) {
  myName = ($('name').value.trim() || 'Player').slice(0, 16); myTeam = pickTeam;
  try { localStorage.setItem('arlt', JSON.stringify({ name: myName, team: myTeam })); } catch (e) {}
  modeNote();
  $('lobbyErr').textContent = ''; $('hostBtn').disabled = $('joinBtn').disabled = true;
  room = code; relay = new Relay(room);
  try { await relay.connect(); }
  catch (e) { $('lobbyErr').textContent = e.message; $('hostBtn').disabled = $('joinBtn').disabled = false; relay = null; return; }
  relay.on('down', (m) => onDown(m, false));
  if (host) startHosting();
  try { history.replaceState(null, '', '?room=' + room + (params.has('local') ? '&local' : '')); } catch (e) {}
  $('roomShow').textContent = room; $('roomTag').textContent = 'Room ' + room;
  show('lobby', false); show('setup', true);
  show('setupAR', mode === 'xr'); show('setupCam', mode !== 'xr');
  $('startBtn').textContent = mode === 'xr' ? 'START AR' : 'START';
  // say hello until the host answers, then keep the clock in sync
  const hello = () => { if (!welcomed) up({ type: 'hello', name: myName, team: myTeam, mode }); };
  hello(); setInterval(hello, 1000);
  setInterval(() => { if (welcomed) up({ type: 'ping', c: Date.now() }); }, 1500); // also keeps me from being timed out
  setTimeout(() => { if (!welcomed) $('netNote').textContent = `No host answered in room ${room} yet. Is the host's page open on this room code?`; }, 6000);
}
const CODE = 'ABCDEFGHJKMNPQRSTUVWXYZ';
$('hostBtn').addEventListener('click', () => { let c = ''; for (let i = 0; i < 4; i++) c += CODE[Math.floor(Math.random() * CODE.length)]; enterRoom(c, true); });
$('joinBtn').addEventListener('click', () => {
  const c = $('room').value.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(c)) { $('lobbyErr').textContent = 'Enter the 4-letter room code from the host.'; return; }
  enterRoom(c, false);
});
const sliderText = () => { spot.f = +$('fwd').value; spot.r = +$('right').value; $('fwdV').textContent = spot.f + ' m'; $('rightV').textContent = spot.r + ' m'; };
$('fwd').addEventListener('input', sliderText); $('right').addEventListener('input', sliderText); sliderText();
$('backBtn').addEventListener('click', leave);

function leave() {
  try { up({ type: 'bye' }); } catch (e) {}
  try { const s = renderer.xr.getSession(); s && s.end(); } catch (e) {}
  setTimeout(() => { location.href = location.pathname + (params.has('local') ? '?local' : ''); }, 150);
}

$('startBtn').addEventListener('click', async () => {
  $('setupErr').textContent = '';
  try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume && ac.resume(); } catch (e) {}
  try { navigator.wakeLock && navigator.wakeLock.request('screen').catch(() => {}); } catch (e) {}
  rglow.material.color.setHex(TEAM[myTeam]);
  if (mode === 'xr') {
    show('hud', true); // the AR overlay root must be visible when AR starts
    try {
      const session = await navigator.xr.requestSession('immersive-ar', { requiredFeatures: ['local-floor'], optionalFeatures: ['dom-overlay'], domOverlay: { root: $('hud') } });
      renderer.xr.setReferenceSpaceType('local-floor');
      await renderer.xr.setSession(session);
      session.addEventListener('select', fire);
      session.addEventListener('end', () => { if (playing) leave(); });
      xrStartedAt = performance.now(); calibrated = false;
      beginPlay('Hold still on the pad… calibrating');
    } catch (e) { show('hud', false); $('setupErr').textContent = 'Could not start AR: ' + e.message + '. You can tick "Test without camera" in the lobby, or use camera mode.'; }
    return;
  }
  if (mode === 'cam') {
    try {
      if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') await DeviceOrientationEvent.requestPermission();
    } catch (e) { /* denied: fall back to drag */ }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      const v = $('cam'); v.srcObject = stream; show('cam', true); await v.play().catch(() => {});
    } catch (e) { $('setupErr').textContent = 'Camera blocked (' + e.message + '). Playing without the camera view.'; }
    setTimeout(() => { if (devQ) yawOffset = -yawOfQ(devQ); else toast('No motion sensor access: drag to aim', 2500); }, 400);
  } else {
    scene.background = new THREE.Color(0x0b0d14); grid.visible = true;
  }
  setCalib({ x: 0, z: 0, yaw: 0 }); calibrated = true;
  beginPlay('');
});

function beginPlay(status) {
  playing = true; hp = rules.maxHp; ammo = rules.magSize; hudHp();
  show('setup', false); show('hud', true); renderer.domElement.classList.remove('hide');
  show('realign', true);
  $('status').textContent = status;
  if (status) toast(status, 2200);
}

// ------------------------------------------------------------------ loop
function resize() { if (renderer.xr.isPresenting) return; renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); }
addEventListener('resize', resize); resize();
let lastPose = 0, lastT = performance.now();
renderer.setAnimationLoop((t, frame) => {
  const now = performance.now() / 1000, dt = Math.min(0.05, (performance.now() - lastT) / 1000); lastT = performance.now();
  if (playing) {
    updatePose(frame);
    if (calibrated && welcomed && performance.now() - lastPose > 100) { lastPose = performance.now(); const s = sharedPose(); up({ type: 'pose', t: serverNow(), p: s.p, yaw: s.yaw }); }
    if (fireHeld) fire();
    if (reloadEnd && reloadEnd <= now) { reloadEnd = 0; ammo = rules.magSize; }
    // status line
    let st = '';
    if (!calibrated) st = 'Hold still on the pad… calibrating';
    else if (!isHost && Date.now() - lastState > 5000) st = 'Waiting for the host…';
    $('status').textContent = st;
    if (!alive) $('deadT').textContent = `Back in the game in ${Math.max(0, Math.ceil(deadUntil - now))}`;
    $('ammo').innerHTML = reloadEnd > now ? 'RELOADING' : `${ammo} <small>/ ${rules.magSize}</small>`;
  }
  // other players
  const k = 1 - Math.exp(-12 * dt);
  for (const v of views.values()) {
    v.pos.lerp(v.tp, k);
    v.yaw += ((((v.tyaw - v.yaw) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) * k;
    v.g.position.copy(v.pos); v.g.rotation.y = v.yaw;
    v.g.visible = calibrated;
    v.hb.visible = showHB && v.alive;
    v.hbMat.color.setHex(now < v.flashUntil ? 0xffffff : v.alive ? v.col : 0x777777);
    v.gem.rotation.y += dt * 2;
  }
  // rifle and effects
  recoil = Math.max(0, recoil - dt * 8);
  const rl = reloadEnd > now ? Math.sin((1 - (reloadEnd - now) / (rules.reloadMs / 1000)) * Math.PI) : 0;
  rifle.position.set(RIFLE.x, RIFLE.y - 0.06 * rl, RIFLE.z + 0.03 * recoil);
  rifle.rotation.set(0.1 * recoil - 0.45 * rl, 0.04, 0.2 * rl);
  rifle.visible = playing && alive;
  mflash.visible = now < flashUntil;
  for (let i = tracers.length - 1; i >= 0; i--) { const tr = tracers[i], age = now - tr.born; tr.m.material.opacity = 1 - age / 0.15; if (age > 0.15) { scene.remove(tr.m); tr.m.geometry.dispose(); tr.m.material.dispose(); tracers.splice(i, 1); } }
  hitT = Math.max(0, hitT - dt * 4); $('hit').style.opacity = hitT;
  if (toastUntil && performance.now() > toastUntil) { show('toast', false); toastUntil = 0; }
  renderer.render(scene, camera);
});

// test hook (used only by automated checks)
window.__arlt = { get state() { return { playing, calibrated, welcomed, isHost, hp, ammo, alive, players: players.map((p) => ({ n: p.name, hp: p.hp, alive: p.alive, k: p.kills, tracked: p.tracked })) }; }, setDrag(y, p) { dragYaw = y; dragPitch = p; }, setSpot(f, r) { spot.f = f; spot.r = r; } };
})();
