import { getStore } from "@netlify/blobs";

const MOD = "20062012";
const ROUND_MS = 150000;   // 2:30 — durasi suit DAN bet sama
const NEXT_DELAY = 8000;   // jeda otomatis antar round
const AFK_CUT = 0.3;       // AFK pertama: saldo -30%
const MAX_AFK = 2;         // AFK ke-2: eliminasi
const COMP = 0.2;          // seri / kedua AFK: taruhan kembali +20%
const CHAT_KEEP = 200;

const rid = () => Math.random().toString(36).slice(2, 8);
const fresh = () => ({
  sid: rid(), v: 0, players: {}, reg: { open: false, deadline: null }, startMoney: 1000, mode: "normal",
  phase: "lobby", round: 0, active: false, roundStart: 0, nextAt: 0, queue: [], plan: [], acts: {}, last: null,
  chat: [], cseq: 0,
});
const byId = (s, id) => Object.values(s.players).find(p => p.id === id);
const playingIds = (s) => Object.values(s.players).filter(x => x.playing).map(x => x.id);
const cleanName = (n) => String(n || "").replace(/[@<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 16).trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function push(s, m) {
  m.i = ++s.cseq; m.t = Date.now(); s.chat.push(m);
  if (s.chat.length > CHAT_KEEP) s.chat = s.chat.slice(-CHAT_KEEP);
}
const say = (s, text) => push(s, { sys: true, text });

// Rapikan state lama / baru supaya field selalu lengkap (idempotent).
function normalize(s) {
  s.sid ||= rid(); s.v ||= 0; s.queue ||= []; s.chat ||= []; s.cseq ||= 0; s.nextAt ||= 0;
  delete s.pairs;
  for (const c of s.chat) if (!c.i) c.i = ++s.cseq;
  for (const p of Object.values(s.players)) { p.afk ||= 0; p.elim ||= ""; }
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const validPair = (s, pr) => pr.every(id => byId(s, id)?.playing);

function refill(s) {
  const part = shuffle(playingIds(s));
  s.queue = [];
  for (let i = 0; i + 1 < part.length; i += 2) s.queue.push([part[i], part[i + 1]]);
  if (part.length % 2) say(s, `${byId(s, part[part.length - 1]).name} istirahat di siklus ini (hanya bertaruh).`);
}

function beginRound(s, now) {
  s.queue = s.queue.filter(pr => validPair(s, pr));
  if (!s.queue.length) refill(s);
  if (!s.queue.length) { s.nextAt = 0; say(s, "Pemain aktif kurang dari 2, permainan tidak bisa dilanjutkan."); return false; }
  const pair = s.queue.shift();
  s.round++; s.roundStart = now; s.acts = {}; s.active = true; s.nextAt = 0;
  s.plan = [{ duel: pair, bet: playingIds(s).filter(id => !pair.includes(id)) }];
  say(s, `Round ${s.round}: ${byId(s, pair[0]).name} vs ${byId(s, pair[1]).name}!`);
  return true;
}

function allDone(s) {
  const done = (id, bettor) => { const pl = byId(s, id); return !!s.acts[id] || !pl || !pl.playing || (bettor && pl.money <= 0); };
  return s.plan.every(m => m.duel.every(id => done(id, false)) && m.bet.every(id => done(id, true)));
}

function eliminate(s, pl, why) {
  pl.playing = false; pl.elim = why;
  say(s, `🚫 ${pl.name} dieliminasi (${why}).`);
}

function resolve(s, now) {
  const items = s.plan.map(m => {
    const [a, b] = m.duel, pa = s.acts[a]?.pick, pb = s.acts[b]?.pick;
    let w;
    if (pa == null && pb == null) w = "none";
    else if (pb == null) w = a;
    else if (pa == null) w = b;
    else if (pa === pb) w = "draw";
    else w = (pa + 1) % 3 === pb ? a : b;
    for (const id of m.duel) {
      if (s.acts[id]?.pick == null) continue;
      byId(s, id).money += w === "draw" ? 50 : w === id ? 100 : 50;
    }
    const bets = [];
    for (const id of m.bet) {
      const t = s.acts[id]?.bet; if (!t) continue;
      const ret = (w === "none" || w === "draw") ? Math.floor(t.amt * (1 + COMP)) : t.on === w ? t.amt * 2 : 0;
      byId(s, id).money += ret;
      bets.push({ id, on: t.on, amt: t.amt, ret });
    }
    return { duel: m.duel, picks: [pa ?? null, pb ?? null], winner: w, bets };
  });

  // AFK: duelis tidak memilih / penebak (yang masih punya saldo) tidak bertaruh
  const afkIds = [];
  for (const m of s.plan) {
    for (const id of m.duel) if (s.acts[id]?.pick == null) afkIds.push(id);
    for (const id of m.bet) { const pl = byId(s, id); if (!s.acts[id] && pl && pl.money > 0) afkIds.push(id); }
  }
  const afk = [];
  for (const id of afkIds) {
    const pl = byId(s, id);
    if (!pl || !pl.playing) continue;
    pl.afk = (pl.afk || 0) + 1;
    if (pl.afk >= MAX_AFK) {
      afk.push({ id, n: pl.afk, cut: 0, out: true });
      eliminate(s, pl, `AFK ${pl.afk}x`);
    } else {
      const cut = pl.money > 0 ? Math.floor(pl.money * AFK_CUT) : 0;
      pl.money -= cut;
      afk.push({ id, n: pl.afk, cut, out: false });
      say(s, `⚠️ ${pl.name} AFK (${pl.afk}/${MAX_AFK}): saldo -${Math.round(AFK_CUT * 100)}% (-${cut}G).`);
    }
  }

  for (const p of Object.values(s.players))
    if (p.debt > 0 && p.money >= p.debt * 1.5) { p.money -= p.debt; p.debt = 0; }

  s.last = { round: s.round, mode: s.mode, items, afk };
  s.active = false;
  say(s, `Round ${s.round} selesai.`);
  s.queue = s.queue.filter(pr => validPair(s, pr));
  if (playingIds(s).length < 2) { s.nextAt = 0; say(s, "Pemain aktif tersisa kurang dari 2. Permainan selesai."); }
  else if (s.queue.length) s.nextAt = now + NEXT_DELAY;
  else { s.nextAt = 0; say(s, "Semua pasangan sudah bertanding. Moderator bisa menambah round baru."); }
}

function tick(s, now) {
  if (s.reg.open && s.reg.deadline && now > s.reg.deadline) { s.reg.open = false; say(s, "Pendaftaran ditutup."); }
  if (s.active && (now >= s.roundStart + ROUND_MS || allDone(s))) resolve(s, now);
  if (!s.active && s.phase === "playing" && s.nextAt && now >= s.nextAt) beginRound(s, now);
}

function view(s, p, now) {
  const m = s.active ? s.plan.find(m => m.duel.includes(p.id) || m.bet.includes(p.id)) : null;
  const done = {};
  for (const mm of s.plan) for (const id of [...mm.duel, ...mm.bet]) done[id] = !!s.acts[id];
  return {
    now, sid: s.sid, v: s.v, phase: s.phase, round: s.round, active: s.active, roundStart: s.roundStart, nextAt: s.nextAt || 0,
    roundMs: ROUND_MS, reg: s.reg, startMoney: s.startMoney, mode: s.mode,
    players: Object.entries(s.players).map(([c, { id, name, money, debt, mod, playing, afk, elim }]) =>
      ({ id, name, money, debt, mod, playing, afk, elim, ...(p.mod ? { code: c } : {}) })),
    plan: s.active ? s.plan : [], done, last: s.last, chat: s.chat.slice(-60),
    mine: { id: p.id, mod: p.mod, money: p.money, debt: p.debt, playing: p.playing, afk: p.afk, elim: p.elim,
      role: m ? (m.duel.includes(p.id) ? "duel" : "bet") : "idle", match: m || null, act: s.acts[p.id] || null },
  };
}

// Mengembalikan {err} | {json} | {view: player}
function handle(s, b, code, now) {
  tick(s, now);
  const p = s.players[code];
  const err = (e) => ({ err: e });

  if (b.action === "register") {
    const name = cleanName(b.name);
    if (!name) return err("Nama wajib diisi.");
    const c = code || String(Math.floor(100000 + Math.random() * 900000));
    if (s.players[c]) return err("Kode sudah dipakai. Pilih kode lain atau kosongkan.");
    const isMod = c === MOD;
    if (!isMod && (!s.reg.open || s.phase !== "lobby")) return err("Pendaftaran sedang ditutup.");
    if (Object.values(s.players).some(x => x.name.toLowerCase() === name.toLowerCase())) return err("Nama sudah dipakai.");
    s.players[c] = { id: rid(), name, money: s.startMoney, debt: 0, mod: isMod, playing: false, afk: 0, elim: "" };
    say(s, `${name} bergabung.`);
    return { json: { ok: true, code: c } };
  }
  if (b.action === "login") return p ? { json: { ok: true, code } } : err("Kode tidak ditemukan.");
  if (!p) return { json: { error: "auth" } };

  switch (b.action) {
    case "setup": {
      if (!p.mod) return err("Khusus moderator.");
      if (s.phase === "lobby") {
        s.startMoney = Math.max(1, Math.floor(+b.startMoney) || 1000);
        s.mode = b.mode === "pokemon" ? "pokemon" : "normal";
      }
      if (b.open !== undefined) {
        s.reg.open = !!b.open;
        s.reg.deadline = b.deadline ? +b.deadline : null;
        say(s, b.open ? "Pendaftaran dibuka!" : "Pendaftaran ditutup moderator.");
      }
      break;
    }
    case "start": {
      if (!p.mod || s.phase !== "lobby") return err("Tidak bisa memulai.");
      const reg = Object.values(s.players).filter(x => !x.mod);
      if (reg.length < 2) return err("Minimal 2 peserta (selain moderator).");
      const part = shuffle(reg.length % 2 ? [...reg, p] : [...reg]);
      for (const x of Object.values(s.players)) { x.money = s.startMoney; x.debt = 0; x.afk = 0; x.elim = ""; x.playing = part.includes(x); }
      s.queue = []; s.round = 0;
      s.phase = "playing"; s.reg.open = false;
      say(s, p.playing ? "Permainan dimulai! Moderator ikut bermain karena peserta ganjil." : "Permainan dimulai!");
      beginRound(s, now);
      break;
    }
    case "reset": {
      if (!p.mod) return err("Khusus moderator.");
      Object.assign(s, { phase: "lobby", round: 0, active: false, roundStart: 0, queue: [], plan: [], acts: {}, last: null, nextAt: 0 });
      s.reg.open = false;
      for (const x of Object.values(s.players)) { x.money = s.startMoney; x.debt = 0; x.playing = false; x.afk = 0; x.elim = ""; }
      say(s, "Permainan direset oleh moderator. Peserta tetap terdaftar.");
      break;
    }
    case "nextround": {
      if (!p.mod || s.phase !== "playing" || s.active) return err("Round belum bisa dimulai.");
      if (playingIds(s).length < 2) return err("Pemain aktif kurang dari 2.");
      beginRound(s, now);
      break;
    }
    case "kick": {
      if (!p.mod) return err("Khusus moderator.");
      const ent = Object.entries(s.players).find(([, x]) => x.id === b.id);
      if (!ent) return err("Peserta tidak ditemukan.");
      const [c, x] = ent;
      if (x.mod) return err("Moderator tidak bisa di-kick.");
      if (s.phase === "lobby") { delete s.players[c]; say(s, `${x.name} dikeluarkan moderator dari pendaftaran.`); }
      else if (!x.playing) return err("Peserta ini sudah tidak ikut bermain.");
      else eliminate(s, x, "di-kick moderator");
      break;
    }
    case "rename": {
      const name = cleanName(b.name);
      if (!name) return err("Nama wajib diisi.");
      if (Object.values(s.players).some(x => x !== p && x.name.toLowerCase() === name.toLowerCase())) return err("Nama sudah dipakai.");
      if (name !== p.name) { say(s, `${p.name} mengganti nama menjadi ${name}.`); p.name = name; }
      break;
    }
    case "pick": {
      const k = +b.pick;
      if (!s.active || !p.playing || ![0, 1, 2].includes(k)) return err("Tidak bisa.");
      if (!s.plan.some(m => m.duel.includes(p.id))) return err("Kamu bukan peserta suit.");
      if (now > s.roundStart + ROUND_MS) return err("Waktu suit habis.");
      if (s.acts[p.id]) return err("Sudah memilih.");
      s.acts[p.id] = { pick: k };
      break;
    }
    case "bet": {
      const m = s.plan.find(m => m.bet.includes(p.id)), amt = Math.floor(+b.amt);
      if (!s.active || !m || !p.playing) return err("Kamu tidak sedang bertaruh.");
      if (now > s.roundStart + ROUND_MS) return err("Waktu bet habis.");
      if (s.acts[p.id]) return err("Taruhan sudah dipasang.");
      if (!m.duel.includes(b.on)) return err("Pilih salah satu pemain.");
      if (!(amt > 0) || amt > p.money) return err("Nominal tidak valid.");
      p.money -= amt; s.acts[p.id] = { bet: { amt, on: b.on } };
      push(s, { sys: true, k: "sup", a: p.id, b: b.on });
      break;
    }
    case "borrow": {
      if (!s.active || !p.playing || p.money > 0) return err("Pinjaman belum tersedia.");
      const amt = Math.floor(s.startMoney * 0.5);
      p.money += amt; p.debt += amt;
      say(s, `${p.name} meminjam ${amt}G.`);
      break;
    }
    case "chat": {
      const text = String(b.text || "").trim().slice(0, 500);
      if (text) push(s, { id: p.id, name: p.name, text });
      break;
    }
  }
  if (s.active && allDone(s)) resolve(s, now);
  return { view: p };
}

// Semua request: baca state + etag → ubah → tulis HANYA jika etag belum berubah.
// Kalau ada request lain yang menulis duluan, ulangi dari state terbaru.
// Inilah yang mencegah chat / taruhan saling menimpa (penyebab chat "hilang").
export default async (req) => {
  const store = getStore({ name: "gambling", consistency: "strong" });
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const code = String(b.code || "").trim();

  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await store.getWithMetadata("s", { type: "json" });
    const raw = cur ? JSON.stringify(cur.data) : null;
    const s = cur ? cur.data : fresh();
    if (cur && !s.chat) s.chat = (await store.get("chat", { type: "json" })) || []; // migrasi chat versi lama
    normalize(s);

    const now = Date.now();
    const out = handle(s, b, code, now);

    if (JSON.stringify(s) !== raw) {
      s.v++;
      const r = await store.setJSON("s", s, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
      if (r && r.modified === false) {
        if (out.err) return Response.json({ error: out.err });
        await sleep(15 + Math.random() * 60);
        continue;
      }
    }
    if (out.err) return Response.json({ error: out.err });
    if (out.view) return Response.json(view(s, out.view, now));
    return Response.json(out.json);
  }
  return Response.json({ error: "Server sibuk, coba lagi." });
};

export const config = { path: "/api" };
