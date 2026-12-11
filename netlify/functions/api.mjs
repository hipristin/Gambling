import { getStore } from "@netlify/blobs";

const MOD = "20062012", DUEL_MS = 180000, ROUND_MS = 300000;
const fresh = () => ({ players: {}, reg: { open: false, deadline: null }, startMoney: 1000, mode: "normal",
  phase: "lobby", round: 0, active: false, roundStart: 0, pairs: [], plan: [], acts: {}, last: null, chat: [] });
const rid = () => Math.random().toString(36).slice(2, 8);
const byId = (s, id) => Object.values(s.players).find(p => p.id === id);
const say = (s, text) => { s.chat.push({ sys: true, text, t: Date.now() }); s.chat = s.chat.slice(-500); };

function mkPlan(s) {
  const pair = s.pairs[(s.round - 1) % s.pairs.length];
  const rest = Object.values(s.players).filter(x => x.playing && !pair.includes(x.id)).map(x => x.id);
  return [{ duel: pair, bet: rest }];
}

function beginRound(s, now) {
  s.round++;
  if (s.round > 1 && (s.round - 1) % s.pairs.length === 0) {
    const part = Object.values(s.players).filter(x => x.playing);
    for (let i = part.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [part[i], part[j]] = [part[j], part[i]]; }
    s.pairs = []; for (let i = 0; i < part.length; i += 2) s.pairs.push([part[i].id, part[i + 1].id]);
  }
  s.roundStart = now; s.acts = {}; s.plan = mkPlan(s); s.active = true; s.nextAt = 0;
  const [x, y] = s.plan[0].duel;
  say(s, `Round ${s.round}: ${byId(s, x).name} vs ${byId(s, y).name}!`);
}

function allDone(s, now) {
  return s.plan.every(m =>
    m.duel.every(id => s.acts[id] || now > s.roundStart + DUEL_MS) &&
    m.bet.every(id => s.acts[id] || byId(s, id).money <= 0));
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
      const ret = w === "none" ? Math.floor(t.amt * 1.1) : w === "draw" ? t.amt : t.on === w ? t.amt * 2 : 0;
      byId(s, id).money += ret;
      bets.push({ id, on: t.on, amt: t.amt, ret });
    }
    return { duel: m.duel, picks: [pa ?? null, pb ?? null], winner: w, bets };
  });
  for (const p of Object.values(s.players))
    if (p.debt > 0 && p.money >= p.debt * 1.5) { p.money -= p.debt; p.debt = 0; }
  s.last = { round: s.round, mode: s.mode, items };
  s.active = false;
  say(s, `Round ${s.round} selesai.`);
  if (s.round % s.pairs.length !== 0) s.nextAt = now + 8000;
  else { s.nextAt = 0; say(s, "Semua pasangan sudah bertanding. Moderator bisa menambah round baru."); }
}

function tick(s, now) {
  if (s.reg.open && s.reg.deadline && now > s.reg.deadline) { s.reg.open = false; say(s, "Pendaftaran ditutup."); }
  if (s.active && (now >= s.roundStart + ROUND_MS || allDone(s, now))) resolve(s, now);
  if (!s.active && s.phase === "playing" && s.nextAt && now >= s.nextAt) beginRound(s, now);
}

function view(s, p, now) {
  const m = s.active ? s.plan.find(m => m.duel.includes(p.id) || m.bet.includes(p.id)) : null;
  const done = {};
  for (const mm of s.plan) for (const id of [...mm.duel, ...mm.bet]) done[id] = !!s.acts[id];
  return { now, phase: s.phase, round: s.round, active: s.active, roundStart: s.roundStart, nextAt: s.nextAt || 0,
    duelMs: DUEL_MS, roundMs: ROUND_MS, reg: s.reg, startMoney: s.startMoney, mode: s.mode,
    players: Object.entries(s.players).map(([c, { id, name, money, debt, mod, playing }]) => ({ id, name, money, debt, mod, playing, ...(p.mod ? { code: c } : {}) })),
    plan: s.active ? s.plan : [], done, last: s.last, chat: s.chat.slice(-100),
    mine: { id: p.id, mod: p.mod, money: p.money, debt: p.debt, playing: p.playing,
      role: m ? (m.duel.includes(p.id) ? "duel" : "bet") : "idle", match: m || null, act: s.acts[p.id] || null } };
}

export default async (req) => {
  const store = getStore({ name: "gambling", consistency: "strong" });
  const s = (await store.get("s", { type: "json" })) || fresh();
  s.chat = (await store.get("chat", { type: "json" })) || s.chat || [];
  const snap = (o) => JSON.stringify(o);
  const { chat: c0, ...r0 } = s, snapS = snap(r0), snapC = snap(c0);
  const save = async () => {
    const { chat, ...rest } = s;
    if (snap(rest) !== snapS) await store.setJSON("s", rest);
    if (snap(chat) !== snapC) await store.setJSON("chat", chat);
  };
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const now = Date.now();
  const E = (error) => Response.json({ error });
  tick(s, now);
  const code = String(b.code || "").trim();
  let p = s.players[code];

  if (b.action === "register") {
    const name = String(b.name || "").trim().slice(0, 16);
    if (!name) return E("Nama wajib diisi.");
    const c = code || String(Math.floor(100000 + Math.random() * 900000));
    if (s.players[c]) return E("Kode sudah dipakai. Pilih kode lain atau kosongkan.");
    const isMod = c === MOD;
    if (!isMod && (!s.reg.open || s.phase !== "lobby")) return E("Pendaftaran sedang ditutup.");
    if (Object.values(s.players).some(x => x.name.toLowerCase() === name.toLowerCase())) return E("Nama sudah dipakai.");
    s.players[c] = { id: rid(), name, money: s.startMoney, debt: 0, mod: isMod, playing: false };
    say(s, `${name} bergabung.`);
    await save();
    return Response.json({ ok: true, code: c });
  }
  if (b.action === "login") return p ? Response.json({ ok: true, code }) : E("Kode tidak ditemukan.");
  if (!p) return Response.json({ error: "auth" });

  switch (b.action) {
    case "setup": {
      if (!p.mod) return E("Khusus moderator.");
      if (s.phase === "lobby") s.startMoney = Math.max(1, Math.floor(+b.startMoney) || 1000);
      s.mode = b.mode === "pokemon" ? "pokemon" : "normal";
      if (b.open !== undefined) {
        s.reg.open = !!b.open;
        s.reg.deadline = b.deadline ? +b.deadline : null;
        say(s, b.open ? "Pendaftaran dibuka!" : "Pendaftaran ditutup moderator.");
      }
      break;
    }
    case "start": {
      if (!p.mod || s.phase !== "lobby") return E("Tidak bisa memulai.");
      const reg = Object.values(s.players).filter(x => !x.mod);
      if (reg.length < 2) return E("Minimal 2 peserta (selain moderator).");
      const part = reg.length % 2 ? [...reg, p] : reg;
      for (let i = part.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [part[i], part[j]] = [part[j], part[i]]; }
      for (const x of Object.values(s.players)) { x.money = s.startMoney; x.debt = 0; x.playing = part.includes(x); }
      s.pairs = []; for (let i = 0; i < part.length; i += 2) s.pairs.push([part[i].id, part[i + 1].id]);
      s.phase = "playing"; s.reg.open = false;
      say(s, p.playing ? "Permainan dimulai! Moderator ikut bermain karena peserta ganjil." : "Permainan dimulai!");
      beginRound(s, now);
      break;
    }
    case "reset": {
      if (!p.mod) return E("Khusus moderator.");
      Object.assign(s, { phase: "lobby", round: 0, active: false, roundStart: 0, pairs: [], plan: [], acts: {}, last: null, nextAt: 0 });
      s.reg.open = false;
      for (const x of Object.values(s.players)) { x.money = s.startMoney; x.debt = 0; x.playing = false; }
      say(s, "Permainan direset oleh moderator. Peserta tetap terdaftar.");
      break;
    }
    case "nextround": {
      if (!p.mod || s.phase !== "playing" || s.active) return E("Round belum bisa dimulai.");
      beginRound(s, now);
      break;
    }
    case "pick": {
      const k = +b.pick;
      if (!s.active || !p.playing || ![0, 1, 2].includes(k)) return E("Tidak bisa.");
      if (!s.plan.some(m => m.duel.includes(p.id))) return E("Kamu bukan peserta suit.");
      if (now > s.roundStart + DUEL_MS) return E("Waktu suit habis.");
      if (s.acts[p.id]) return E("Sudah memilih.");
      s.acts[p.id] = { pick: k };
      break;
    }
    case "bet": {
      const m = s.plan.find(m => m.bet.includes(p.id)), amt = Math.floor(+b.amt);
      if (!s.active || !m) return E("Kamu tidak sedang bertaruh.");
      if (s.acts[p.id]) return E("Taruhan sudah dipasang.");
      if (!m.duel.includes(b.on)) return E("Pilih salah satu pemain.");
      if (!(amt > 0) || amt > p.money) return E("Nominal tidak valid.");
      p.money -= amt; s.acts[p.id] = { bet: { amt, on: b.on } };
      break;
    }
    case "borrow": {
      if (!s.active || !p.playing || p.money > 0) return E("Pinjaman belum tersedia.");
      const amt = Math.floor(s.startMoney * 0.5);
      p.money += amt; p.debt += amt;
      say(s, `${p.name} meminjam ${amt}G.`);
      break;
    }
    case "chat": {
      const text = String(b.text || "").trim().slice(0, 500);
      if (text) { s.chat.push({ id: p.id, name: p.name, text, t: now }); s.chat = s.chat.slice(-500); }
      break;
    }
  }
  if (s.active && allDone(s, now)) resolve(s, now);
  await save();
  return Response.json(view(s, p, now));
};

export const config = { path: "/api" };
