// AR Laser Tag – game rules and hit judging. Runs on the HOST phone only.
// Same logic as the Node server (server/src/game.js), adapted for the web version:
// player ids are strings and yaw uses three.js's convention (forward = -Z).
(function (root) {
  'use strict';

  const CFG = {
    maxHp: 100, damage: 25, magSize: 12, reloadMs: 2000, fireIntervalMs: 250,
    respawnMs: 8000, spawnProtectMs: 2000, friendlyFire: false,
    // Hitbox capsule built from the phone pose; generous because phone AR drifts.
    bodyRadius: 0.4, bodyBelowPhone: 1.3, bodyAbovePhone: 0.45, bodyBehindPhone: 0.25,
    maxRange: 25, minRange: 0.3,
    maxRewindMs: 600,   // relay adds latency, so allow a longer rewind than the LAN server
    historyMs: 1500,
    idleKickMs: 12000,
    // Live-camera aim assist: the shooter's phone saw a person under the crosshair and names who it
    // thinks it is. Accept if that player's map position is within this angle of the shot.
    assistMaxDeg: 40, // wide enough to absorb GPS error (~3-5 m outdoors)
  };

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const fwd = (yaw) => [-Math.sin(yaw), 0, -Math.cos(yaw)];

  function capsuleFromPose(pose, cfg) {
    const f = fwd(pose.yaw);
    const cx = pose.p[0] - f[0] * cfg.bodyBehindPhone, cz = pose.p[2] - f[2] * cfg.bodyBehindPhone;
    const r = cfg.bodyRadius;
    const lo = pose.p[1] - cfg.bodyBelowPhone + r;
    const hi = Math.max(lo, pose.p[1] + cfg.bodyAbovePhone - r);
    return { a: [cx, lo, cz], b: [cx, hi, cz], r };
  }

  // Closest approach between the shot ray and a capsule's core segment (Ericson 5.1.9).
  function closestRaySegment(o, d, maxT, a, b) {
    const d1 = [d[0] * maxT, d[1] * maxT, d[2] * maxT], d2 = sub(b, a), r = sub(o, a);
    const A = dot(d1, d1), E = dot(d2, d2), F = dot(d2, r);
    let s, t;
    if (E <= 1e-9) { t = 0; s = clamp(-dot(d1, r) / A, 0, 1); }
    else {
      const C = dot(d1, r), B = dot(d1, d2), den = A * E - B * B;
      s = den > 1e-9 ? clamp((B * F - C * E) / den, 0, 1) : 0;
      t = (B * s + F) / E;
      if (t < 0) { t = 0; s = clamp(-C / A, 0, 1); } else if (t > 1) { t = 1; s = clamp((B - C) / A, 0, 1); }
    }
    const p = [o[0] + d1[0] * s - (a[0] + d2[0] * t), o[1] + d1[1] * s - (a[1] + d2[1] * t), o[2] + d1[2] * s - (a[2] + d2[2] * t)];
    return { dist: Math.sqrt(dot(p, p)), t: s * maxT };
  }

  function lerpAngle(a, b, k) {
    const diff = ((b - a) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
    return a + diff * k;
  }

  function poseAt(h, time) {
    if (!h.length) return null;
    if (time <= h[0].t) return h[0];
    const last = h[h.length - 1];
    if (time >= last.t) return last;
    for (let i = h.length - 1; i > 0; i--) {
      const a = h[i - 1], b = h[i];
      if (time >= a.t) {
        const k = (time - a.t) / Math.max(1, b.t - a.t);
        return { t: time, p: [0, 1, 2].map((j) => a.p[j] + (b.p[j] - a.p[j]) * k), yaw: lerpAngle(a.yaw, b.yaw, k) };
      }
    }
    return h[0];
  }

  function findHit(o, dir, targets, cfg) {
    const l = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const d = [dir[0] / l, dir[1] / l, dir[2] / l];
    let best = null;
    for (const tg of targets) {
      const cap = capsuleFromPose(tg.pose, cfg);
      const res = closestRaySegment(o, d, cfg.maxRange, cap.a, cap.b);
      if (res.dist <= cap.r && res.t > cfg.minRange && (!best || res.t < best.t)) best = { id: tg.id, t: res.t };
    }
    return best;
  }

  const okVec = (v) => Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === 'number' && isFinite(x));
  const r3 = (v) => v.map((x) => Math.round(x * 1000) / 1000);

  class Game {
    // send(msg, toId?) delivers to one player (toId) or everyone (no toId).
    constructor(send, now = () => Date.now(), cfg = CFG) {
      this.cfg = cfg; this.now = now; this.out = send;
      this.players = new Map();
      this.geo0 = null; // [lat, lon] of the shared map origin (the host's first good GPS fix)
    }

    ensure(id) {
      let p = this.players.get(id);
      if (!p) {
        p = { id, name: 'Player', team: '', hp: this.cfg.maxHp, alive: true, kills: 0, deaths: 0,
          ammo: this.cfg.magSize, reloadUntil: 0, lastFire: 0, respawnAt: 0, protectedUntil: 0,
          history: [], lastSeen: this.now(), mode: '' };
        this.players.set(id, p);
      }
      p.lastSeen = this.now();
      return p;
    }

    handle(id, msg) {
      if (typeof id !== 'string' || !msg || typeof msg.type !== 'string') return;
      if (msg.type === 'ping') { this.out({ type: 'pong', c: msg.c, s: this.now() }, id); this.ensureKnown(id); return; }
      if (msg.type === 'hello') {
        const p = this.ensure(id);
        p.name = String(msg.name || 'Player').slice(0, 16);
        p.team = msg.team === 'blue' ? 'blue' : msg.team === 'red' ? 'red' : '';
        p.mode = String(msg.mode || '').slice(0, 8);
        this.out({ type: 'welcome', id, serverTime: this.now(), maxHp: this.cfg.maxHp, magSize: this.cfg.magSize,
          reloadMs: this.cfg.reloadMs, fireIntervalMs: this.cfg.fireIntervalMs, respawnMs: this.cfg.respawnMs }, id);
        this.out({ type: 'joined', id, name: p.name, team: p.team });
        return;
      }
      const p = this.players.get(id);
      if (!p) return; // must say hello first
      p.lastSeen = this.now();
      if (msg.type === 'pose') this.onPose(p, msg);
      else if (msg.type === 'fire') this.onFire(p, msg);
      else if (msg.type === 'reload') this.startReload(p);
      else if (msg.type === 'bye') this.remove(id);
      else if (msg.type === 'geo' && !this.geo0 && isFinite(msg.lat) && isFinite(msg.lon) && Math.abs(msg.lat) <= 90 && Math.abs(msg.lon) <= 180) {
        this.geo0 = [msg.lat, msg.lon]; // first good GPS fix from anyone becomes the map origin
      }
    }

    ensureKnown(id) { const p = this.players.get(id); if (p) p.lastSeen = this.now(); }

    remove(id) {
      if (this.players.delete(id)) this.out({ type: 'left', id });
    }

    clampTime(t) {
      const now = this.now();
      if (typeof t !== 'number' || !isFinite(t)) return now;
      return Math.min(now, Math.max(now - this.cfg.maxRewindMs, t));
    }

    onPose(p, m) {
      if (!okVec(m.p) || typeof m.yaw !== 'number') return;
      const t = this.clampTime(m.t), h = p.history;
      if (h.length && t < h[h.length - 1].t) return;
      h.push({ t, p: m.p.slice(0, 3), yaw: m.yaw });
      const cut = this.now() - this.cfg.historyMs;
      while (h.length > 2 && h[0].t < cut) h.shift();
    }

    startReload(p) {
      const now = this.now();
      if (!p.alive || p.reloadUntil > now || p.ammo === this.cfg.magSize) return;
      p.reloadUntil = now + this.cfg.reloadMs;
      this.out({ type: 'ammo', ammo: p.ammo, reloading: true, reloadMs: this.cfg.reloadMs }, p.id);
    }

    onFire(p, m) {
      const now = this.now();
      if (!p.alive || !okVec(m.o) || !okVec(m.d) || p.reloadUntil > now) return;
      if (now - p.lastFire < this.cfg.fireIntervalMs * 0.8) return;
      if (p.ammo <= 0) { this.startReload(p); return; }
      p.lastFire = now; p.ammo -= 1;
      const t = this.clampTime(m.t), targets = [];
      for (const o of this.players.values()) {
        if (o === p || !o.alive || !o.history.length || o.protectedUntil > now) continue;
        if (!this.cfg.friendlyFire && p.team && p.team === o.team) continue;
        targets.push({ id: o.id, pose: poseAt(o.history, t) });
      }
      let hit = findHit(m.o, m.d, targets, this.cfg), assisted = false;
      if (!hit && typeof m.aim === 'string') {
        const tg = targets.find((x) => x.id === m.aim);
        if (tg) {
          const cap = capsuleFromPose(tg.pose, this.cfg);
          const v = sub([(cap.a[0] + cap.b[0]) / 2, (cap.a[1] + cap.b[1]) / 2, (cap.a[2] + cap.b[2]) / 2], m.o);
          const dist = Math.sqrt(dot(v, v)), dl = Math.sqrt(dot(m.d, m.d)) || 1;
          const ang = Math.acos(clamp(dot(v, m.d) / ((dist || 1) * dl), -1, 1)) * 180 / Math.PI;
          if (dist <= this.cfg.maxRange && ang <= this.cfg.assistMaxDeg) { hit = { id: tg.id, t: dist }; assisted = true; }
        }
      }
      this.out({ type: 'shot', shooter: p.id, o: r3(m.o), d: r3(m.d), hit: hit ? hit.id : '', len: hit ? Math.round(hit.t * 100) / 100 : 0, assist: assisted });
      this.out({ type: 'ammo', ammo: p.ammo, reloading: false }, p.id);
      if (hit) this.applyHit(p, this.players.get(hit.id));
      if (p.ammo === 0) this.startReload(p);
    }

    applyHit(s, t) {
      t.hp = Math.max(0, t.hp - this.cfg.damage);
      this.out({ type: 'hit', shooter: s.id, target: t.id, hp: t.hp });
      if (t.hp === 0) {
        t.alive = false; t.deaths++; s.kills++;
        t.respawnAt = this.now() + this.cfg.respawnMs;
        this.out({ type: 'eliminated', target: t.id, by: s.id, respawnMs: this.cfg.respawnMs });
      }
    }

    tick() {
      const now = this.now();
      for (const p of [...this.players.values()]) {
        if (now - p.lastSeen > this.cfg.idleKickMs) { this.remove(p.id); continue; }
        if (p.reloadUntil && p.reloadUntil <= now) {
          p.reloadUntil = 0; p.ammo = this.cfg.magSize;
          this.out({ type: 'ammo', ammo: p.ammo, reloading: false }, p.id);
        }
        if (!p.alive && p.respawnAt <= now) {
          p.alive = true; p.hp = this.cfg.maxHp; p.ammo = this.cfg.magSize; p.reloadUntil = 0;
          p.protectedUntil = now + this.cfg.spawnProtectMs;
          this.out({ type: 'respawn', id: p.id, hp: p.hp });
          this.out({ type: 'ammo', ammo: p.ammo, reloading: false }, p.id);
        }
      }
      const players = [...this.players.values()].map((p) => {
        const last = p.history[p.history.length - 1];
        return { id: p.id, name: p.name, team: p.team, hp: p.hp, alive: p.alive, kills: p.kills, deaths: p.deaths, mode: p.mode,
          tracked: !!last, p: last ? r3(last.p) : [0, 0, 0], yaw: last ? Math.round(last.yaw * 1000) / 1000 : 0 };
      });
      this.out({ type: 'state', s: now, players, geo: this.geo0 });
    }
  }

  root.LT = { CFG, Game, capsuleFromPose, closestRaySegment, findHit, poseAt, fwd };
  if (typeof module !== 'undefined') module.exports = root.LT;
})(typeof window !== 'undefined' ? window : globalThis);
