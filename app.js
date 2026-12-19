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
let solo = false; // drone practice: no room, no calibration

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
  if (!geo.origin && Array.isArray(m.geo) && m.geo.length === 2) geo.origin = m.geo;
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
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.38, 40), m); ring.rotation.x = -Math.PI / 2; ring.position.y = 0.01; ring.visible = false; world.add(ring); // no pad any more
  const arrow = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.25, 3), m); arrow.rotation.x = -Math.PI / 2; arrow.position.set(0, 0.02, -0.55); arrow.visible = false; world.add(arrow);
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
// (Legacy two-point floor calibration; no longer used: calibration is automatic from GPS + compass.)
let hitSrc = null, calStep = 0, calA = null;
const reticle = new THREE.Mesh(new THREE.RingGeometry(0.12, 0.16, 32), new THREE.MeshBasicMaterial({ color: 0xffd23f, side: THREE.DoubleSide }));
reticle.rotation.x = -Math.PI / 2; reticle.visible = false; scene.add(reticle);
const markA = new THREE.Mesh(new THREE.CircleGeometry(0.1, 24), new THREE.MeshBasicMaterial({ color: 0x3ddc78, side: THREE.DoubleSide }));
markA.rotation.x = -Math.PI / 2; markA.visible = false; scene.add(markA);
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

// ------------------------------------------------------------------ automatic calibration: GPS + compass
// Shared map = metres east (+X) and north (-Z) of the host's first GPS fix; yaw 0 = facing north.
// The compass gives every phone the same north; GPS gives every phone a position on the map;
// AR tracking (Android) carries you smoothly between GPS updates.
let compassYaw = null, compassAt = 0, absQ = null;
const wrapA = (a) => ((a % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
// Android Chrome: orientation relative to true north
addEventListener('deviceorientationabsolute', (e) => {
  if (e.alpha == null) return;
  const d2r = Math.PI / 180, orient = ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * d2r;
  eul.set(e.beta * d2r, e.alpha * d2r, -e.gamma * d2r, 'YXZ');
  absQ = absQ || new THREE.Quaternion();
  absQ.setFromEuler(eul).multiply(q1).multiply(q0.setFromAxisAngle(zee, -orient));
  compassYaw = yawOfQ(absQ); compassAt = performance.now();
});
// iPhone: Safari gives the compass heading on the normal orientation event
addEventListener('deviceorientation', (e) => {
  if (e.webkitCompassHeading == null || absQ) return;
  compassYaw = -e.webkitCompassHeading * Math.PI / 180; compassAt = performance.now();
});
const geo = { fix: null, origin: null, err: '', watch: null, pairs: [], pos: new THREE.Vector3(0, EYE, 0) };
function startGeo() {
  if (geo.watch !== null || !navigator.geolocation) { if (!navigator.geolocation) geo.err = 'This browser has no location access'; return; }
  geo.watch = navigator.geolocation.watchPosition((p) => {
    geo.fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.max(2, p.coords.accuracy || 50) };
    geo.err = '';
    if (isHost && !geo.origin && geo.fix.acc <= 50) { geo.origin = [geo.fix.lat, geo.fix.lon]; game.geo0 = geo.origin; }
    if (mode === 'xr' && geo.origin && geo.fix.acc <= 30) {
      const g = enu(geo.fix.lat, geo.fix.lon);
      geo.pairs.push({ a: [camera.position.x, camera.position.z], g, acc: geo.fix.acc });
      if (geo.pairs.length > 25) geo.pairs.shift();
    }
  }, (e) => { geo.err = e.code === 1 ? 'Location is blocked: allow precise location for this site in the browser settings' : 'Location error: ' + e.message; },
  { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
// lat/lon -> shared map metres (three.js frame: +X east, -Z north)
function enu(lat, lon) {
  const o = geo.origin, n = (lat - o[0]) * 110540, e = (lon - o[1]) * 111320 * Math.cos(o[0] * Math.PI / 180);
  return [e, -n];
}
const autoCal = { sx: 0, sz: 0, n: 0, yaw: null };
let geoSentAt = 0;
// Android AR: align this phone's AR space to the shared map, refining all game long.
function xrAutoCalibrate() {
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  if (compassYaw !== null && performance.now() - compassAt < 400 && Math.abs(fwdV.y) < 0.7) {
    const v = Math.atan2(-fwdV.x, -fwdV.z) - compassYaw; // AR yaw minus true-north yaw
    const k = autoCal.n < 40 ? 0.15 : 0.01; autoCal.n++;
    autoCal.sx += (Math.cos(v) - autoCal.sx) * k; autoCal.sz += (Math.sin(v) - autoCal.sz) * k;
    autoCal.yaw = Math.atan2(autoCal.sz, autoCal.sx);
  }
  if (autoCal.yaw === null || !geo.origin || !geo.pairs.length) return;
  // Where the map origin sits in AR space: average over GPS fixes, weighted by GPS accuracy.
  const c = Math.cos(autoCal.yaw), s = Math.sin(autoCal.yaw);
  let wx = 0, wz = 0, ws = 0;
  for (const p of geo.pairs) {
    const w = 1 / (p.acc * p.acc), gx = p.g[0] * c + p.g[1] * s, gz = -p.g[0] * s + p.g[1] * c;
    wx += (p.a[0] - gx) * w; wz += (p.a[1] - gz) * w; ws += w;
  }
  setCalib({ x: wx / ws, z: wz / ws, yaw: autoCal.yaw });
  if (!calibrated && autoCal.n >= 20) { calibrated = true; toast('Located. Go!', 1500); buzz(60); }
}
// Camera mode (iPhone and phones without AR): position straight from GPS, direction from the compass.
function camAutoCalibrate() {
  if (geo.origin && geo.fix) {
    const g = enu(geo.fix.lat, geo.fix.lon);
    geo.pos.x += (g[0] - geo.pos.x) * 0.05; geo.pos.z += (g[1] - geo.pos.z) * 0.05;
    if (!calibrated && compassYaw !== null) { geo.pos.set(g[0], EYE, g[1]); calibrated = true; toast('Located. Go!', 1500); buzz(60); }
  }
  if (devQ && !absQ && compassYaw !== null && performance.now() - compassAt < 1000) {
    yawOffset += wrapA(compassYaw - yawOfQ(devQ) - yawOffset) * 0.05; // iPhone: steer gyro yaw to the compass
  }
}
function geoStatus() {
  if (geo.err) return geo.err;
  if (!geo.fix) return 'Getting your GPS location… (works best outdoors)';
  if (!geo.origin) return isHost ? 'Getting a good GPS fix…' : "Waiting for the host's GPS location…";
  if (compassYaw === null) return 'Waiting for the compass… wave the phone in a figure 8';
  return `Locating you… GPS ±${Math.round(geo.fix.acc)} m`;
}

function updatePose(frame) {
  if (mode === 'xr') {
    const ref = renderer.xr.getReferenceSpace();
    const pose = frame && ref && frame.getViewerPose(ref);
    if (!pose) return false;
    const p = pose.transform.position, o = pose.transform.orientation;
    camera.position.set(p.x, p.y, p.z); camera.quaternion.set(o.x, o.y, o.z, o.w);
    if (!solo) xrAutoCalibrate();
    if (calStep && hitSrc) {
      const r = frame.getHitTestResults(hitSrc), hp = r.length && r[0].getPose(ref);
      reticle.visible = !!hp;
      if (hp) reticle.position.set(hp.transform.position.x, hp.transform.position.y, hp.transform.position.z);
    } else reticle.visible = false;
  } else {
    if (mode === 'cam' && !solo) { camAutoCalibrate(); camera.position.copy(geo.pos); }
    else camera.position.set(spot.r, EYE, -spot.f);
    if (mode === 'cam' && absQ) camera.quaternion.copy(absQ);
    else if (devQ && mode === 'cam') { qYaw.setFromAxisAngle(UP, yawOffset); camera.quaternion.copy(qYaw).multiply(devQ); }
    else camera.quaternion.setFromEuler(eul.set(dragPitch, dragYaw, 0, 'YXZ'));
  }
  camera.updateMatrixWorld(true);
  return true;
}
function calTap() {
  if (!reticle.visible) { toast('Point the camera at the floor and move it slowly until the yellow ring appears', 2200); return; }
  if (calStep === 1) { calA = reticle.position.clone(); markA.position.set(calA.x, calA.y + 0.005, calA.z); markA.visible = true; calStep = 2; buzz(40); return; }
  const dx = reticle.position.x - calA.x, dz = reticle.position.z - calA.z;
  if (Math.hypot(dx, dz) < 1) { toast('Marker B must be at least 1 m from the pad (3 m is best)', 2200); return; }
  // Origin = pad centre; "forward" = from the pad towards marker B. Both are real floor points,
  // so the result doesn't depend on how the phone was held.
  setCalib({ x: calA.x, z: calA.z, yaw: Math.atan2(-dx, -dz) });
  calStep = 0; markA.visible = false; reticle.visible = false; calibrated = true; buzz(60);
  toast('Calibrated. Go!', 1500);
}
function calibrateXR() { // fallback when the phone has no floor hit-test
  // You stand on the pad; the phone is held ~0.25 m in front of you.
  const yaw = yawOfQ(camera.quaternion);
  setCalib({ x: camera.position.x + Math.sin(yaw) * 0.25, z: camera.position.z + Math.cos(yaw) * 0.25, yaw });
  calibrated = true;
  toast('Calibrated. Go!', 1500);
}
function realign() {
  if (mode === 'xr') { autoCal.n = 0; geo.pairs.length = 0; toast('Re-locating…', 1500); return; } // start averaging afresh
  if (mode === 'cam') { if (!solo) { calibrated = false; toast('Re-locating…', 1500); } return; } // snaps to the next GPS fix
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
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  let endDist = C.maxRange;
  if (solo) endDist = shootDrones(camera.position, fwdV);
  else { const s = sharedPose(); up({ type: 'fire', t: serverNow(), o: s.p, d: s.d, aim: aimId() }); }
  tracer(muzzle.getWorldPosition(new THREE.Vector3()), camera.position.clone().addScaledVector(fwdV, endDist), TEAM[myTeam]);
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
  show('setupAR', mode !== 'preview'); show('setupCam', mode === 'preview');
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

$('startBtn').addEventListener('click', () => startPlaying());
async function startPlaying() {
  $('setupErr').textContent = '';
  try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume && ac.resume(); } catch (e) {}
  try { navigator.wakeLock && navigator.wakeLock.request('screen').catch(() => {}); } catch (e) {}
  rglow.material.color.setHex(TEAM[myTeam]);
  if (mode === 'xr') {
    show('hud', true); // the AR overlay root must be visible when AR starts
    try {
      const session = await navigator.xr.requestSession('immersive-ar', { requiredFeatures: ['local-floor'], optionalFeatures: ['hit-test', 'dom-overlay', 'camera-access'], domOverlay: { root: $('hud') } });
      renderer.xr.setReferenceSpaceType('local-floor');
      await renderer.xr.setSession(session);
      try { const vs = await session.requestReferenceSpace('viewer'); hitSrc = await session.requestHitTestSource({ space: vs }); } catch (e) { hitSrc = null; }
      session.addEventListener('select', () => { if (calStep) calTap(); else fire(); });
      session.addEventListener('end', () => { if (playing) leave(); });
      xrStartedAt = performance.now(); calibrated = false;
      if (solo) { setCalib({ x: 0, z: 0, yaw: 0 }); calibrated = true; beginPlay('Drones incoming! Tap the screen or hold FIRE'); return; }
      startGeo();
      beginPlay('Allow precise location if asked. Locating you…');
      loadDetector();
    } catch (e) { show('hud', false); if (solo) { show('lobby', true); $('lobbyErr').textContent = 'Could not start AR: ' + e.message; return; } $('setupErr').textContent = 'Could not start AR: ' + e.message + '. You can tick "Test without camera" in the lobby, or use camera mode.'; }
    return;
  }
  if (mode === 'cam') {
    try {
      if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') await DeviceOrientationEvent.requestPermission();
    } catch (e) { /* denied: fall back to drag */ }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      const v = $('cam'); v.srcObject = stream; show('cam', true); await v.play().catch(() => {});
      if (!solo) loadDetector();
    } catch (e) { $('setupErr').textContent = 'Camera blocked (' + e.message + '). Playing without the camera view.'; }
    setTimeout(() => { if (!devQ && !absQ) toast('No motion sensor access: drag to aim', 2500); }, 600);
    if (!solo) startGeo();
  } else {
    scene.background = new THREE.Color(0x0b0d14); grid.visible = true;
  }
  setCalib({ x: 0, z: 0, yaw: 0 });
  calibrated = solo || mode === 'preview'; // camera mode calibrates itself once GPS + compass are in
  beginPlay(solo ? 'Drones incoming! Hold FIRE or tap the screen' : calibrated ? '' : 'Allow location and motion if asked. Locating you…');
}

function beginPlay(status) {
  playing = true; hp = rules.maxHp; ammo = rules.magSize; hudHp();
  show('setup', false); show('hud', true); renderer.domElement.classList.remove('hide');
  show('realign', true);
  $('status').textContent = status;
  if (status) toast(status, 2200);
}

// ------------------------------------------------------------------ live camera: person detection
// A small AI model (MediaPipe, runs on the phone) finds people in the camera image ~6 times a second.
// Boxes lock onto real players; a shot with a person under the crosshair names who it thinks that is
// (the host still checks it against the map, see game.js assistMaxDeg).
const det = { ready: false, loading: false, last: 0, at: 0, boxes: [], canvas: document.createElement('canvas'), misses: 0, warned: false };
const DET_W = 256, MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const camLive = () => det.at > 0 && performance.now() - det.at < 700;
async function loadDetector() {
  if (det.loading || det.ready || mode === 'preview') return;
  det.loading = true;
  try {
    const mp = await import(MP + '/vision_bundle.mjs');
    const files = await mp.FilesetResolver.forVisionTasks(MP + '/wasm');
    const opts = (delegate) => ({ baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite', delegate },
      runningMode: 'IMAGE', scoreThreshold: 0.35, maxResults: 6, categoryAllowlist: ['person'] });
    try { det.model = await mp.ObjectDetector.createFromOptions(files, opts('GPU')); }
    catch (e) { det.model = await mp.ObjectDetector.createFromOptions(files, opts('CPU')); }
    det.ready = true;
    showHB = false; $('hbx').textContent = 'Hitboxes: off';
    toast('Live camera ON: boxes lock onto players', 2000);
  } catch (e) { toast('Live camera unavailable (' + (e.message || e) + '). The game still works.', 3500); }
  det.loading = false;
}
let xrBinding = null, pipe = null;
function makePipe(gl, W, H) {
  const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, 'attribute vec2 p;varying vec2 uv;void main(){uv=p*0.5+0.5;gl_Position=vec4(p,0.0,1.0);}'));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, 'precision mediump float;varying vec2 uv;uniform sampler2D t;void main(){gl_FragColor=texture2D(t,uv);}'));
  gl.linkProgram(prog);
  const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const rt = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, rt);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  const fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt, 0);
  return { W, H, prog, vbo, fbo, attr: gl.getAttribLocation(prog, 'p'), loc: gl.getUniformLocation(prog, 't'), buf: new Uint8Array(W * H * 4) };
}
// Android AR: copy the AR camera picture (WebXR raw camera access) into a small canvas.
function grabXR(frame) {
  const ref = renderer.xr.getReferenceSpace(), pose = frame && ref && frame.getViewerPose(ref);
  const view = pose && pose.views[0];
  if (!view || !view.camera || typeof XRWebGLBinding === 'undefined') return null;
  const gl = renderer.getContext();
  xrBinding = xrBinding || new XRWebGLBinding(frame.session, gl);
  const tex = xrBinding.getCameraImage(view.camera);
  if (!tex) return null;
  const W = DET_W, H = Math.max(1, Math.round(DET_W * view.camera.height / view.camera.width));
  if (gl.bindVertexArray) gl.bindVertexArray(null);
  if (!pipe || pipe.W !== W || pipe.H !== H) pipe = makePipe(gl, W, H);
  gl.bindFramebuffer(gl.FRAMEBUFFER, pipe.fbo); gl.viewport(0, 0, W, H);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE);
  gl.useProgram(pipe.prog); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(pipe.loc, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, pipe.vbo); gl.enableVertexAttribArray(pipe.attr); gl.vertexAttribPointer(pipe.attr, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, pipe.buf);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  renderer.resetState(); // hand WebGL back to three.js
  const c = det.canvas; if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const ctx = c.getContext('2d'), img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) img.data.set(pipe.buf.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4); // GL rows are bottom-up
  ctx.putImageData(img, 0, 0);
  return { map: (x, y) => [x / W * innerWidth, y / H * innerHeight] };
}
// Camera mode (iPhone): the <video> fills the screen with object-fit: cover.
function grabVideo() {
  const v = $('cam'); if (!v.videoWidth) return null;
  const W = DET_W, H = Math.round(DET_W * v.videoHeight / v.videoWidth), c = det.canvas;
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  c.getContext('2d').drawImage(v, 0, 0, W, H);
  const s = Math.max(innerWidth / v.videoWidth, innerHeight / v.videoHeight), dw = v.videoWidth * s, dh = v.videoHeight * s;
  const ox = (innerWidth - dw) / 2, oy = (innerHeight - dh) / 2;
  return { map: (x, y) => [ox + x / W * dw, oy + y / H * dh] };
}
function runDetection(frame) {
  try {
    const src = mode === 'xr' ? grabXR(frame) : mode === 'cam' ? grabVideo() : null;
    if (!src) {
      if (++det.misses === 30 && !det.warned) { det.warned = true; toast("Live camera: this phone didn't share the AR camera picture, so boxes are off", 3000); }
      return;
    }
    const r = det.model.detect(det.canvas);
    det.boxes = (r.detections || []).map((d) => {
      const b = d.boundingBox, a = src.map(b.originX, b.originY), z = src.map(b.originX + b.width, b.originY + b.height);
      return { x0: Math.min(a[0], z[0]), y0: Math.min(a[1], z[1]), x1: Math.max(a[0], z[0]), y1: Math.max(a[1], z[1]), id: '' };
    });
    det.at = performance.now();
    matchBoxes();
  } catch (e) { det.ready = false; toast('Live camera stopped (' + (e.message || e) + ')', 3000); }
}
// Where a player's chest should appear on screen, from the shared map.
const projV = new THREE.Vector3();
function projectChest(v) {
  projV.set(0, -0.4, C.bodyBehindPhone); v.g.localToWorld(projV);
  let cam = camera;
  if (renderer.xr.isPresenting) { const xc = renderer.xr.getCamera(); cam = (xc.cameras && xc.cameras[0]) || xc; }
  projV.project(cam);
  if (projV.z > 1 || projV.z < -1) return null; // behind me
  return [(projV.x + 1) / 2 * innerWidth, (1 - projV.y) / 2 * innerHeight];
}
// Name each detected person: the player whose map position lands closest on screen.
function matchBoxes() {
  const cand = [];
  for (const [id, v] of views) { if (!v.alive) continue; const sp = projectChest(v); if (sp) cand.push({ id, sp }); }
  for (const b of det.boxes) {
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    let best = null, bd = Infinity;
    for (const c of cand) { const d = Math.hypot(c.sp[0] - cx, c.sp[1] - cy); if (d < bd) { bd = d; best = c; } }
    if (best && bd < innerWidth * 0.45) { b.id = best.id; cand.splice(cand.indexOf(best), 1); }
  }
}
const isEnemy = (id) => teamOf(id) !== myTeam;
function aimId() {
  if (!camLive()) return '';
  const cx = innerWidth / 2, cy = innerHeight / 2;
  const b = det.boxes.find((q) => cx >= q.x0 && cx <= q.x1 && cy >= q.y0 && cy <= q.y1);
  if (!b) return '';
  if (b.id) return isEnemy(b.id) ? b.id : '';
  let best = '', bd = Infinity; // unnamed person: the enemy predicted closest to the crosshair
  for (const [id, v] of views) {
    if (!v.alive || !isEnemy(id)) continue;
    const sp = projectChest(v); if (!sp) continue;
    const d = Math.hypot(sp[0] - cx, sp[1] - cy); if (d < bd) { bd = d; best = id; }
  }
  return best;
}
const boxEls = [];
function drawBoxes() {
  const list = camLive() ? det.boxes : [], cx = innerWidth / 2, cy = innerHeight / 2;
  while (boxEls.length < list.length) { const d = document.createElement('div'); d.className = 'bx'; d.appendChild(document.createElement('b')); $('boxes').appendChild(d); boxEls.push(d); }
  boxEls.forEach((el, i) => {
    const b = list[i];
    if (!b) { el.style.display = 'none'; return; }
    const p = b.id ? players.find((q) => q.id === b.id) : null;
    const lock = cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1;
    el.style.display = 'block';
    el.style.left = b.x0 + 'px'; el.style.top = b.y0 + 'px'; el.style.width = (b.x1 - b.x0) + 'px'; el.style.height = (b.y1 - b.y0) + 'px';
    el.style.color = p ? colOf(p.team) : '#ffffff';
    el.classList.toggle('lock', lock);
    el.firstChild.textContent = p ? `${p.name} · ${p.hp} HP` : lock ? 'TARGET' : 'Player';
  });
}

// ------------------------------------------------------------------ drone practice (solo, no setup)
// Virtual drones fly around you in your own AR space and shoot back. Nothing to calibrate:
// they are placed relative to where you are standing and looking.
const drones = [];
let dronesDown = 0, nextDroneAt = 0, droneTipUntil = 0;
const droneMat = new THREE.MeshLambertMaterial({ color: 0x2a2f3a });
function makeDrone(now) {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshLambertMaterial({ color: 0x2a2f3a, emissive: 0x000000 });
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), bodyMat); body.scale.set(1.3, 0.55, 1.3); g.add(body);
  const a1 = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.02, 0.035), droneMat); a1.rotation.y = Math.PI / 4; g.add(a1);
  const a2 = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.02, 0.035), droneMat); a2.rotation.y = -Math.PI / 4; g.add(a2);
  const rotors = [];
  for (const [x, z] of [[0.22, 0.22], [-0.22, 0.22], [0.22, -0.22], [-0.22, -0.22]]) {
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.006, 18), new THREE.MeshBasicMaterial({ color: 0x9fe8ff, transparent: true, opacity: 0.4 }));
    r.position.set(x, 0.04, z); g.add(r); rotors.push(r);
  }
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 8), new THREE.MeshBasicMaterial({ color: 0xff2a3a })); eye.position.set(0, -0.03, 0.18); g.add(eye);
  const lc = document.createElement('canvas'); lc.width = 128; lc.height = 20;
  const bar = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(lc), depthTest: false }));
  bar.scale.set(0.42, 0.066, 1); bar.position.set(0, 0.3, 0); g.add(bar);
  const d = { g, bodyMat, rotors, eye, lc, bar, hp: 100, target: new THREE.Vector3(), nextMove: 0, nextShot: now + 2.5 + Math.random() * 2, phase: Math.random() * 10, flashUntil: 0 };
  placeDrone(d, true); d.g.position.copy(d.target).add(new THREE.Vector3(0, 1.5, 0)); // fly in from above
  drawDroneBar(d); scene.add(g);
  return d;
}
function drawDroneBar(d) {
  const x = d.lc.getContext('2d'); x.clearRect(0, 0, 128, 20);
  x.fillStyle = 'rgba(0,0,0,.6)'; x.fillRect(0, 0, 128, 20);
  x.fillStyle = d.hp > 50 ? '#3ddc78' : d.hp > 25 ? '#f0b429' : '#ff3b4e'; x.fillRect(3, 3, 122 * d.hp / 100, 14);
  d.bar.material.map.needsUpdate = true;
}
// A spot 3-7 m away, roughly in front of you (within ~70 degrees), 1.2-2.6 m off the floor.
function placeDrone(d, front) {
  fwdV.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const look = Math.atan2(fwdV.x, fwdV.z);
  const cur = Math.atan2(d.g.position.x - camera.position.x, d.g.position.z - camera.position.z);
  const base = front || !isFinite(cur) ? look : cur;
  const ang = base + (Math.random() - 0.5) * (front ? 2.4 : 1.6);
  const dist = 3 + Math.random() * 4;
  d.target.set(camera.position.x + Math.sin(ang) * dist, 1.2 + Math.random() * 1.4, camera.position.z + Math.cos(ang) * dist);
}
function playerHit(dmg) {
  if (!alive) return;
  hp = Math.max(0, hp - dmg); hudHp(); flash(); sfx.hurt(); buzz(120);
  if (hp === 0) {
    alive = false; fireHeld = false; $('fire').classList.remove('on');
    show('dead', true); $('deadBy').textContent = 'by a drone'; deadUntil = performance.now() / 1000 + 5;
    feed('A drone got you');
  }
}
const sparks = [];
function explode(pos) {
  for (let i = 0; i < 14; i++) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.05), new THREE.MeshBasicMaterial({ color: i % 2 ? 0xffb020 : 0xff3b4e, transparent: true }));
    m.position.copy(pos);
    const v = new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.8, Math.random() - 0.5).multiplyScalar(5);
    scene.add(m); sparks.push({ m, v, born: performance.now() / 1000 });
  }
  beep(220, 40, 0.45, 'sawtooth', 0.14);
}
// Your shot vs the drones: exact ray-sphere test. Returns how far the laser should be drawn.
function shootDrones(o, dir) {
  let best = null, bt = C.maxRange;
  for (const d of drones) {
    const cx = d.g.position.x - o.x, cy = d.g.position.y - o.y, cz = d.g.position.z - o.z;
    const t = cx * dir.x + cy * dir.y + cz * dir.z;
    if (t < 0.3 || t > bt) continue;
    const px = cx - dir.x * t, py = cy - dir.y * t, pz = cz - dir.z * t;
    if (px * px + py * py + pz * pz <= 0.34 * 0.34) { best = d; bt = t; }
  }
  if (!best) return C.maxRange;
  best.hp -= 34; best.flashUntil = performance.now() / 1000 + 0.12; hitT = 1; sfx.tick();
  if (best.hp <= 0) {
    explode(best.g.position); scene.remove(best.g); drones.splice(drones.indexOf(best), 1);
    dronesDown++; feed(`Drone down! (${dronesDown})`); buzz(40);
    nextDroneAt = performance.now() / 1000 + 1.5;
  } else drawDroneBar(best);
  return bt;
}
function tickDrones(now, dt) {
  const want = Math.min(5, 2 + Math.floor(dronesDown / 4));
  if (calibrated && alive && drones.length < want && now >= nextDroneAt) { drones.push(makeDrone(now)); nextDroneAt = now + 1.2; }
  if (!alive && now >= deadUntil) { alive = true; hp = rules.maxHp; ammo = rules.magSize; reloadEnd = 0; hudHp(); show('dead', false); feed('Back in! Drones keep coming'); }
  const k = 1 - Math.exp(-1.3 * dt), speedUp = 1 + dronesDown * 0.04;
  for (const d of drones) {
    if (now >= d.nextMove) { placeDrone(d, false); d.nextMove = now + 2 + Math.random() * 2.5; }
    d.g.position.lerp(d.target, k);
    d.g.position.y += Math.sin(now * 2.2 + d.phase) * 0.004;
    d.g.lookAt(camera.position);
    for (const r of d.rotors) r.rotation.y += dt * 40;
    const charging = now > d.nextShot - 0.45;
    d.eye.scale.setScalar(charging ? 1.9 + Math.sin(now * 40) * 0.3 : 1);
    d.bodyMat.emissive.setHex(now < d.flashUntil ? 0xffffff : 0x000000);
    if (now >= d.nextShot) {
      d.nextShot = now + (1.6 + Math.random() * 1.8) / speedUp;
      if (!alive) continue;
      const from = d.eye.getWorldPosition(new THREE.Vector3());
      const dist = from.distanceTo(camera.position);
      const hit = Math.random() < Math.max(0.15, Math.min(0.45, 0.5 - dist * 0.04));
      const to = camera.position.clone().add(new THREE.Vector3(0, -0.25, 0));
      if (!hit) { const side = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(0.7 + Math.random() * 0.6); to.add(side); }
      tracer(from, to, 0xff2a3a);
      sfx.far();
      if (hit) playerHit(10);
    }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i], age = now - s.born;
    s.v.y -= 9.8 * dt; s.m.position.addScaledVector(s.v, dt); s.m.material.opacity = Math.max(0, 1 - age / 0.7);
    if (age > 0.7) { scene.remove(s.m); sparks.splice(i, 1); }
  }
  $('sR').textContent = dronesDown;
}
function startSolo() {
  modeNote();
  solo = true; welcomed = true; isHost = false;
  myName = ($('name').value.trim() || 'Player').slice(0, 16); myTeam = pickTeam;
  show('lobby', false);
  $('roomTag').textContent = 'drones down'; $('sB').textContent = ''; $('sR').textContent = '0';
  show('board', false); show('tools', false);
  droneTipUntil = performance.now() / 1000 + 4;
  startPlaying();
}
$('droneBtn').addEventListener('click', startSolo);

// ------------------------------------------------------------------ loop
function resize() { if (renderer.xr.isPresenting) return; renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); }
addEventListener('resize', resize); resize();
let lastPose = 0, lastT = performance.now();
renderer.setAnimationLoop((t, frame) => {
  const now = performance.now() / 1000, dt = Math.min(0.05, (performance.now() - lastT) / 1000); lastT = performance.now();
  if (playing) {
    updatePose(frame);
    if (calibrated && welcomed && performance.now() - lastPose > 100) { lastPose = performance.now(); const s = sharedPose(); up({ type: 'pose', t: serverNow(), p: s.p, yaw: s.yaw }); }
    if (det.ready && calibrated && now - det.last > 0.16) { det.last = now; runDetection(frame); }
    if (fireHeld) fire();
    if (solo) tickDrones(now, dt);
    if (isHost && game && !geo.origin && game.geo0) geo.origin = game.geo0; // origin may come from another player's GPS
    // No map origin yet (e.g. the host has no GPS): offer my fix to the host.
    if (!solo && !isHost && welcomed && !geo.origin && geo.fix && geo.fix.acc <= 50 && now - geoSentAt > 2) { geoSentAt = now; up({ type: 'geo', lat: geo.fix.lat, lon: geo.fix.lon, acc: geo.fix.acc }); }
    if (reloadEnd && reloadEnd <= now) { reloadEnd = 0; ammo = rules.magSize; }
    // status line
    let st = '';
    if (calStep === 1) st = 'Step 1 of 2: put the yellow ring on the CENTRE of the START PAD, then tap the screen';
    else if (calStep === 2) st = 'Step 2 of 2: now put the ring on marker B (the X about 3 m in front of the pad) and tap';
    else if (!calibrated) st = geoStatus();
    else if (!solo && mode !== 'preview' && geo.fix && geo.fix.acc > 15) st = `Weak GPS (±${Math.round(geo.fix.acc)} m): move into the open`;
    else if (solo && now < droneTipUntil) st = 'Drones incoming! Tap the screen or hold FIRE';
    else if (!solo && !isHost && Date.now() - lastState > 5000) st = 'Waiting for the host…';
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
    v.label.visible = !camLive();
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
  drawBoxes();
  if (toastUntil && performance.now() > toastUntil) { show('toast', false); toastUntil = 0; }
  renderer.render(scene, camera);
});

// test hook (used only by automated checks)
window.__arlt = { get geo() { return { fix: geo.fix, origin: geo.origin, compass: compassYaw, pos: [camera.position.x, camera.position.z] }; }, get state() { return { playing, calibrated, welcomed, isHost, hp, ammo, alive, players: players.map((p) => ({ n: p.name, hp: p.hp, alive: p.alive, k: p.kills, tracked: p.tracked })) }; }, setDrag(y, p) { dragYaw = y; dragPitch = p; }, setSpot(f, r) { spot.f = f; spot.r = r; }, drones() { return { cam: [camera.position.x, camera.position.y, camera.position.z], list: drones.map((d) => [d.g.position.x, d.g.position.y, d.g.position.z, d.hp]), down: dronesDown }; } };
})();
