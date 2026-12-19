// AR Laser Tag v4 – match rules. Runs on the HOST phone only.
// A hit needs BOTH phones to agree: the shooter's camera sees a body under the crosshair, and the
// receiver is where the shooter aimed (GPS bearing, outdoors) or is facing the shooter (compass,
// indoors). Optional outfit scans let the shooter's camera name the player directly.
(function (root) {
  'use strict';

  const WEAPONS = {
    pulse: { name: 'Pulse Rifle', dmg: 10, mag: 30, everyMs: 120, reloadMs: 1800, auto: true },
    rail: { name: 'Rail Cannon', dmg: 34, mag: 5, everyMs: 650, reloadMs: 2200, auto: false },
  };
  const CFG = {
    maxHp: 100, respawnMs: 6000, protectMs: 2500, countdownMs: 3500,
    matchMs: 5 * 60 * 1000, killLimit: { ffa: 10, team: 20 }, maxPlayers: { ffa: 4, team: 6 },
    idleKickMs: 15000, maxSamples: 24,
  };

  const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
  const R = 6371000, rad = Math.PI / 180;
  function bearingDist(a, b) { // degrees clockwise from north, metres
    const dy = (b.lat - a.lat) * rad * R, dx = (b.lon - a.lon) * rad * R * Math.cos(a.lat * rad);
    return { brg: Math.atan2(dx, dy) / rad, dist: Math.hypot(dx, dy) };
  }
  const okNum = (x) => typeof x === 'number' && isFinite(x);
  const goodGps = (p) => p && okNum(p.lat) && okNum(p.lon) && okNum(p.acc) && p.acc <= 40;

  // Who did a shot hit? The shooter's camera already saw a body in the crosshair; this checks which
  // player it can be, from the shooter's aim and each receiver's own position and facing.
  // Phone compasses and indoor GPS are rough, so a player only counts as "not there" when the
  // evidence is clear: GPS puts them well off the aim line, or their (held-up) phone points away.
  // Returns { best, why } – why explains a miss to the shooter.
  const LIM = { gpsOff: 70, faceOff: 115, minGps: 5, maxPitch: 60 };
  function pickByAim(shooter, aim, enemies) {
    let best = null, bestScore = Infinity, why = enemies.length ? '' : 'none';
    for (const e of enemies) {
      let score;
      const gps = goodGps(shooter.gps) && goodGps(e.gps) ? bearingDist(shooter.gps, e.gps) : null;
      const slack = gps ? shooter.gps.acc + e.gps.acc : 0;
      if (gps && gps.dist > 80 + slack) { why = why || `far:${e.name}:${Math.round(gps.dist)}`; continue; }        // far too far away
      const headingOk = okNum(e.heading) && (!okNum(e.pitch) || Math.abs(e.pitch) <= LIM.maxPitch);              // phone held up, compass usable
      if (gps && okNum(aim) && gps.dist > slack + LIM.minGps) {                                                   // GPS can tell the direction
        const off = Math.abs(wrap180(gps.brg - aim));
        if (off > LIM.gpsOff) { why = why || `gps:${e.name}:${Math.round(off)}`; continue; }                      // clearly somewhere else
        score = off;
      } else if (okNum(aim) && headingOk) {                                                                       // indoors / close: are they turned away?
        const f = Math.abs(wrap180(e.heading - (aim + 180)));
        if (f > LIM.faceOff) { why = why || `away:${e.name}:${Math.round(f)}`; continue; }                        // facing the same way as the shooter
        score = 50 + f;
      } else score = 200;                                                                                         // no usable sensors: trust the camera
      if (score < bestScore) { bestScore = score; best = e; }
    }
    return { best, why: best ? '' : why };
  }

  class Game {
    // send(msg, toId?) delivers to one player (toId) or everyone.
    constructor(send, hostId, mode, now = () => Date.now(), cfg = CFG) {
      this.out = send; this.now = now; this.cfg = cfg; this.hostId = hostId;
      this.mode = mode === 'team' ? 'team' : 'ffa';
      this.players = new Map(); this.phase = 'lobby'; this.phaseAt = now(); this.endsAt = 0;
      this.score = { red: 0, blue: 0 }; this.results = null;
      this.sigs = {}; // player id -> outfit samples [{e: base64 int8 embedding, h: colour histogram}]
    }

    teamFor() {
      if (this.mode !== 'team') return '';
      let r = 0, b = 0; for (const p of this.players.values()) { if (p.team === 'red') r++; else if (p.team === 'blue') b++; }
      return r <= b ? 'red' : 'blue';
    }

    handle(id, m) {
      if (typeof id !== 'string' || !m || typeof m.type !== 'string') return;
      const now = this.now();
      if (m.type === 'ping') { this.out({ type: 'pong', c: m.c, s: now }, id); const q = this.players.get(id); if (q) q.seen = now; return; }
      if (m.type === 'hello') {
        let p = this.players.get(id);
        if (!p) {
          if (this.players.size >= this.cfg.maxPlayers[this.mode]) { this.out({ type: 'full' }, id); return; }
          p = { id, name: 'Player', team: this.teamFor(), hp: this.cfg.maxHp, alive: true, kills: 0, deaths: 0,
            respawnAt: 0, protectUntil: now + this.cfg.protectMs, lastFire: {}, heading: null, gps: null, seen: now };
          this.players.set(id, p);
          this.feed(`${String(m.name || 'Player').slice(0, 16)} joined`);
        }
        p.name = String(m.name || 'Player').slice(0, 16); p.seen = now;
        this.out({ type: 'welcome', id, s: now, mode: this.mode, weapons: WEAPONS, maxHp: this.cfg.maxHp }, id);
        for (const [pid, list] of Object.entries(this.sigs)) this.out({ type: 'sig', id: pid, s: list }, id);
        return;
      }
      const p = this.players.get(id);
      if (!p) return;
      p.seen = now;
      if (m.type === 'pose') {
        if (okNum(m.h)) p.heading = ((m.h % 360) + 360) % 360;
        p.pitch = okNum(m.p) ? m.p : null;
        if (okNum(m.lat) && okNum(m.lon) && okNum(m.acc) && Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180) p.gps = { lat: m.lat, lon: m.lon, acc: Math.max(1, m.acc) };
      } else if (m.type === 'team' && this.mode === 'team' && this.phase === 'lobby') {
        p.team = m.team === 'blue' ? 'blue' : 'red';
      } else if (m.type === 'start' && id === this.hostId && (this.phase === 'lobby' || this.phase === 'over')) {
        this.startMatch();
      } else if (m.type === 'lobby' && id === this.hostId && this.phase === 'over') {
        this.phase = 'lobby'; this.phaseAt = now;
      } else if (m.type === 'scan' && typeof m.target === 'string' && this.players.has(m.target) && Array.isArray(m.s)) {
        const ok = m.s.filter((x) => x && typeof x.e === 'string' && x.e.length < 4000 && Array.isArray(x.h) && x.h.length < 64).slice(0, this.cfg.maxSamples);
        if (!ok.length) return;
        this.sigs[m.target] = (this.sigs[m.target] || []).concat(ok).slice(-this.cfg.maxSamples);
        this.players.get(m.target).scanned = true;
        this.out({ type: 'sig', id: m.target, s: this.sigs[m.target] });
        this.feed(`${p.name} scanned ${this.players.get(m.target).name}`);
      } else if (m.type === 'fire') this.onFire(p, m);
      else if (m.type === 'bye') { this.players.delete(id); delete this.sigs[id]; this.feed(`${p.name} left`); }
    }

    feed(text) { this.out({ type: 'feed', text }); }

    startMatch() {
      const now = this.now();
      this.phase = 'countdown'; this.phaseAt = now; this.score = { red: 0, blue: 0 }; this.results = null;
      for (const p of this.players.values()) Object.assign(p, { hp: this.cfg.maxHp, alive: true, kills: 0, deaths: 0, respawnAt: 0, protectUntil: now + this.cfg.countdownMs + this.cfg.protectMs });
    }

    onFire(p, m) {
      const now = this.now(), w = WEAPONS[m.w];
      if (this.phase !== 'play' || !p.alive || !w) return;
      if (now - (p.lastFire[m.w] || 0) < w.everyMs * 0.7) return;
      p.lastFire[m.w] = now;
      if (p.protectUntil > now) p.protectUntil = now; // shooting ends your spawn protection
      let t = null, why = '';
      if (typeof m.target === 'string' && m.target) t = this.players.get(m.target) || null;   // recognised by an outfit scan
      else if (m.person === true) {                                                               // a body under the crosshair
        const others = [...this.players.values()].filter((e) => e !== p && e.alive && now - e.seen < 5000 && !(this.mode === 'team' && e.team === p.team));
        const enemies = others.filter((e) => e.protectUntil <= now);
        const r = pickByAim(p, okNum(m.h) ? m.h : null, enemies);
        t = r.best; why = !enemies.length && others.length ? 'protect' : r.why;
      } else why = 'nobody';
      if (t && (t === p || !t.alive || t.protectUntil > now || (this.mode === 'team' && t.team === p.team))) { t = null; why = why || 'protect'; }
      this.out({ type: 'shot', by: p.id, w: m.w, hit: t ? t.id : '', why: t ? '' : why });
      if (!t) return;
      t.hp = Math.max(0, t.hp - w.dmg);
      this.out({ type: 'hit', by: p.id, target: t.id, hp: t.hp, dmg: w.dmg, from: okNum(p.heading) ? p.heading : null });
      if (t.hp === 0) {
        t.alive = false; t.deaths++; p.kills++; t.respawnAt = now + this.cfg.respawnMs;
        if (this.mode === 'team') this.score[p.team]++;
        this.out({ type: 'elim', by: p.id, target: t.id, respawnMs: this.cfg.respawnMs });
        const lim = this.cfg.killLimit[this.mode];
        if ((this.mode === 'team' ? this.score[p.team] : p.kills) >= lim) this.endMatch();
      }
    }

    endMatch() {
      this.phase = 'over'; this.phaseAt = this.now();
      const list = [...this.players.values()].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
      this.results = { winner: this.mode === 'team' ? (this.score.red === this.score.blue ? 'draw' : this.score.red > this.score.blue ? 'red' : 'blue') : (list[0] ? list[0].id : ''), score: { ...this.score } };
    }

    tick() {
      const now = this.now();
      for (const p of [...this.players.values()]) {
        if (now - p.seen > this.cfg.idleKickMs) { this.players.delete(p.id); this.feed(`${p.name} left`); continue; }
        if (!p.alive && now >= p.respawnAt && this.phase === 'play') {
          p.alive = true; p.hp = this.cfg.maxHp; p.protectUntil = now + this.cfg.protectMs;
          this.out({ type: 'respawn', id: p.id });
        }
      }
      if (this.phase === 'countdown' && now - this.phaseAt >= this.cfg.countdownMs) { this.phase = 'play'; this.phaseAt = now; this.endsAt = now + this.cfg.matchMs; }
      if (this.phase === 'play' && now >= this.endsAt) this.endMatch();
      const players = [...this.players.values()].map((p) => ({ id: p.id, name: p.name, team: p.team, hp: p.hp, alive: p.alive, kills: p.kills, deaths: p.deaths,
        prot: p.protectUntil > now, scanned: !!p.scanned, gps: goodGps(p.gps) ? [Math.round(p.gps.lat * 1e7) / 1e7, Math.round(p.gps.lon * 1e7) / 1e7] : null, h: okNum(p.heading) ? Math.round(p.heading) : null }));
      this.out({ type: 'state', s: now, mode: this.mode, phase: this.phase, host: this.hostId,
        cd: this.phase === 'countdown' ? Math.max(0, this.cfg.countdownMs - (now - this.phaseAt)) : 0,
        left: this.phase === 'play' ? Math.max(0, this.endsAt - now) : 0, limit: this.cfg.killLimit[this.mode],
        score: this.score, results: this.results, players });
    }
  }

  root.LT = { CFG, WEAPONS, LIM, Game, pickByAim, bearingDist, wrap180 };
  if (typeof module !== 'undefined') module.exports = root.LT;
})(typeof window !== 'undefined' ? window : globalThis);
