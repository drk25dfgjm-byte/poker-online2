'use strict';
/* Poker Amici — fiches VIRTUALI, nessun soldo vero.
   Backend Node senza dipendenze: stato condiviso, login, tavoli, bot. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
/* Dati permanenti: Upstash Redis (gratuito) via REST, se configurato su Render.
   Servono UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN.
   Senza queste variabili si usa data.json locale (solo per test: su Render
   gratuito il file si azzera a ogni riavvio). */
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const DB_KEY = process.env.POKER_DB_KEY || 'poker-amici:db:v1';
const remoteEnabled = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

let db = { users: [], sessions: {}, tables: [], requests: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
let saveTimer = null;
let remoteReady = !remoteEnabled; // true solo dopo lettura remota riuscita
let remoteQueue = Promise.resolve();

async function upstash(commandPath, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(UPSTASH_URL + commandPath, Object.assign({}, options, {
      signal: ctrl.signal,
      headers: Object.assign({ Authorization: 'Bearer ' + UPSTASH_TOKEN }, (options && options.headers) || {}),
    }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error('Upstash HTTP ' + res.status + (data.error ? ': ' + data.error : ''));
    return data.result;
  } finally { clearTimeout(timer); }
}
async function loadRemote() {
  if (!remoteEnabled) { console.log('Persistenza: data.json locale (nessun database esterno configurato)'); return; }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const raw = await upstash('/get/' + encodeURIComponent(DB_KEY));
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed && Array.isArray(parsed.users)) db = Object.assign({ users: [], sessions: {}, tables: [], requests: [] }, parsed);
      }
      remoteReady = true;
      console.log('Persistenza: Upstash Redis collegato, dati permanenti attivi');
      if (!raw && db.users.length) save(); // primo avvio: semina il database dai dati locali
      return;
    } catch (e) {
      console.error('Lettura Upstash fallita (tentativo ' + attempt + '/3):', e.message);
      if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  // Non sovrascrivere mai il database remoto se non siamo riusciti a leggerlo.
  remoteReady = false;
  console.error('ATTENZIONE: database esterno non raggiungibile, scritture remote disattivate per questa sessione. Controlla le variabili su Render.');
}
function queueRemoteSave(snapshot) {
  remoteQueue = remoteQueue.then(async () => {
    try {
      await upstash('/set/' + encodeURIComponent(DB_KEY), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: snapshot,
      });
    } catch (e) { console.error('Salvataggio Upstash fallito:', e.message); }
  });
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const snapshot = JSON.stringify(db);
    try { fs.writeFileSync(DATA_FILE, snapshot); } catch (e) { console.error('save locale', e.message); }
    if (remoteEnabled && remoteReady) queueRemoteSave(snapshot);
  }, 150);
}
const id = () => crypto.randomUUID();
const now = () => Date.now();
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 64).toString('hex'); }
function userById(uid) { return db.users.find(u => u.id === uid); }
function tableById(tid) { return db.tables.find(t => t.id === tid); }
function fmt(n) { return Number(n || 0).toLocaleString('it-IT'); }

/* ---------- Valutazione mano (7 carte) ---------- */
const RANKS = '23456789TJQKA';
function eval7(cards) {
  // cards: [{r:2..14,s:0..3}] -> punteggio confrontabile [categoria, ...tiebreak]
  const combos = [];
  for (let a = 0; a < 7; a++) for (let b = a + 1; b < 7; b++)
    combos.push(cards.filter((_, i) => i !== a && i !== b));
  let best = null;
  for (const c of combos) {
    const s = eval5(c);
    if (!best || cmpScore(s, best) > 0) best = s;
  }
  return best;
}
function cmpScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}
function eval5(c) {
  const ranks = c.map(x => x.r).sort((x, y) => y - x);
  const flush = c.every(x => x.s === c[0].s);
  const uniq = [...new Set(ranks)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    if (uniq.join() === '14,5,4,3,2') straightHigh = 5;
  }
  const counts = {};
  ranks.forEach(r => counts[r] = (counts[r] || 0) + 1);
  const groups = Object.entries(counts).map(([r, n]) => [n, +r]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const g = groups.map(x => x[1]);
  if (flush && straightHigh) return [8, straightHigh];
  if (groups[0][0] === 4) return [7, ...g];
  if (groups[0][0] === 3 && groups[1][0] === 2) return [6, ...g];
  if (flush) return [5, ...ranks];
  if (straightHigh) return [4, straightHigh];
  if (groups[0][0] === 3) return [3, ...g];
  if (groups[0][0] === 2 && groups[1][0] === 2) return [2, ...g];
  if (groups[0][0] === 2) return [1, ...g];
  return [0, ...ranks];
}
const HAND_NAMES = ['Carta alta', 'Coppia', 'Doppia coppia', 'Tris', 'Scala', 'Colore', 'Full', 'Poker', 'Scala colore'];

/* ---------- Tavoli / partita ---------- */
function blindsNow(t) {
  if (!t.startedAt || !t.blindMinutes || t.blindsFrozen) {
    const lvl = t.blindLevel || 0;
    return blindAt(t, lvl);
  }
  const elapsedMin = (now() - t.startedAt) / 60000;
  let lvl = Math.floor(elapsedMin / t.blindMinutes);
  // tetto: big blind non supera blindCap
  while (lvl > 0 && t.bigBlind * Math.pow(2, lvl) > t.blindCap && t.bigBlind * Math.pow(2, lvl - 1) >= t.blindCap) lvl--;
  if (t.bigBlind * Math.pow(2, lvl) > t.blindCap) lvl = Math.max(0, Math.ceil(Math.log2(t.blindCap / t.bigBlind)));
  return blindAt(t, lvl);
}
function blindAt(t, lvl) {
  const bb = Math.min(t.blindCap || Infinity, t.bigBlind * Math.pow(2, lvl));
  const ratio=(t.smallBlind&&t.bigBlind)?t.smallBlind/t.bigBlind:0.5; return { level: lvl, small: Math.max(1, Math.min(bb, Math.round(bb*ratio))), big: bb };
}
function activeSeats(t) { return t.seats.filter(s => s.stack > 0 || s.bet > 0); }
function inHand(t) { return t.seats.filter(s => s.inHand && !s.folded); }
function nextSeatIdx(t, from) {
  for (let i = 1; i <= t.seats.length; i++) {
    const idx = (from + i) % t.seats.length;
    const s = t.seats[idx];
    if (s.inHand && !s.folded && s.stack > 0) return idx;
  }
  return -1;
}
function newDeck() {
  const d = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) d.push({ r, s });
  for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1));[d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
function postBet(t, seat, amount) {
  const pay = Math.min(seat.stack, amount);
  seat.stack -= pay; seat.bet += pay; seat.totalBet += pay; t.pot += pay;
  return pay;
}
function startHand(t) {
  const ready = t.seats.filter(s => s.stack > 0);
  if (ready.length < 2) { t.stage = 'waiting'; t.message = 'In attesa di giocatori con fiches (rebuy o nuove entrate).'; return; }
  t.handNo = (t.handNo || 0) + 1;
  t.deck = newDeck(); t.board = []; t.pot = 0; t.currentBet = 0; t.minRaise = 0;
  t.stage = 'preflop'; t.showdown = false; t.winners = []; t.nextHandAt = null;
  t.seats.forEach(s => { s.hole = []; s.bet = 0; s.totalBet = 0; s.folded = s.stack <= 0; s.inHand = s.stack > 0; s.acted = false; s.lastAction = ''; });
  // dealer ruota tra chi ha stack
  let d = t.dealer == null ? -1 : t.dealer;
  do { d = (d + 1) % t.seats.length; } while (t.seats[d].stack <= 0);
  t.dealer = d;
  const bl = blindsNow(t); t.blinds = bl; t.minRaise = bl.big;
  const heads = ready.length === 2;
  const sbIdx = heads ? d : nextSeatIdx(t, d);
  const bbIdx = nextSeatIdx(t, sbIdx);
  postBet(t, t.seats[sbIdx], bl.small);
  postBet(t, t.seats[bbIdx], bl.big);
  t.seats[sbIdx].lastAction = 'SB ' + fmt(bl.small);
  t.seats[bbIdx].lastAction = 'BB ' + fmt(bl.big);
  t.currentBet = Math.max(t.seats[sbIdx].bet, t.seats[bbIdx].bet);
  ready.forEach(s => { s.hole = [t.deck.pop(), t.deck.pop()]; });
  t.turn = heads ? d : nextSeatIdx(t, bbIdx);
  if (t.turn < 0 || t.seats[t.turn].stack <= 0) t.turn = nextSeatIdx(t, bbIdx);
  t.message = 'Mano ' + t.handNo + ' · Bui ' + fmt(bl.small) + '/' + fmt(bl.big);
  t.turnDeadline = now() + 45000;
  scheduleBots(t); save();
}
function bettingDone(t) {
  const alive = inHand(t);
  if (alive.length <= 1) return true;
  return alive.every(s => s.stack === 0 || (s.acted && s.bet === t.currentBet));
}
function advance(t) {
  // raccogli puntate nel piatto (già conteggiate), azzera bet di giro
  t.seats.forEach(s => { s.bet = 0; s.acted = false; });
  t.currentBet = 0; t.minRaise = (t.blinds ? t.blinds.big : t.bigBlind);
  if (t.stage === 'preflop') { t.board.push(t.deck.pop(), t.deck.pop(), t.deck.pop()); t.stage = 'flop'; }
  else if (t.stage === 'flop') { t.board.push(t.deck.pop()); t.stage = 'turn'; }
  else if (t.stage === 'turn') { t.board.push(t.deck.pop()); t.stage = 'river'; }
  else { return showdown(t); }
  t.message = t.stage.toUpperCase() + ' · Piatto ' + fmt(t.pot);
  const canAct = inHand(t).filter(s => s.stack > 0);
  if (canAct.length === 0) { // tutti all-in: scopri fino in fondo
    while (t.board.length < 5) t.board.push(t.deck.pop());
    return showdown(t);
  }
  t.turn = nextSeatIdx(t, t.dealer);
  t.turnDeadline = now() + 45000;
  scheduleBots(t); save();
}
function endHand(t, winners, text) {
  const share = Math.floor(t.pot / winners.length);
  let rest = t.pot - share * winners.length;
  winners.forEach(s => { s.stack += share + (rest-- > 0 ? 1 : 0); });
  t.winners = winners.map(s => s.name);
  t.message = text;
  t.stage = 'showdown'; t.showdown = true; t.turn = -1;
  t.nextHandAt = now() + 7000; // mani automatiche dopo l'avvio admin
  save();
  setTimeout(() => { if (tableById(t.id) === t && t.status === 'playing' && t.stage === 'showdown') startHand(t); }, 7200);
}
function showdown(t) {
  const alive = inHand(t);
  if (alive.length === 1) return endHand(t, alive, alive[0].name + ' vince ' + fmt(t.pot) + ' (tutti fold)');
  let best = null; const scored = alive.map(s => {
    const score = eval7([...s.hole, ...t.board]);
    if (!best || cmpScore(score, best) > 0) best = score;
    return { s, score };
  });
  const winners = scored.filter(x => cmpScore(x.score, best) === 0).map(x => x.s);
  endHand(t, winners, winners.map(s => s.name).join(', ') + ' vince ' + fmt(t.pot) + ' con ' + HAND_NAMES[best[0]]);
}
function applyAction(t, seat, action, amount) {
  const toCall = t.currentBet - seat.bet;
  if (action === 'fold') { seat.folded = true; seat.lastAction = 'FOLD'; }
  else if (action === 'check') {
    if (toCall > 0) throw new Error('Non puoi checkare: devi chiamare ' + fmt(toCall));
    seat.lastAction = 'CHECK';
  } else if (action === 'call') {
    postBet(t, seat, toCall); seat.lastAction = seat.stack === 0 ? 'ALL-IN' : 'CALL ' + fmt(seat.bet);
  } else if (action === 'raise') {
    const target = Math.floor(amount || 0);
    const maxTarget = seat.bet + seat.stack;
    if (target <= t.currentBet) throw new Error('Rilancio troppo basso');
    if (target < t.currentBet + t.minRaise && target < maxTarget)
      throw new Error('Rilancio minimo a ' + fmt(t.currentBet + t.minRaise));
    const raiseSize = target - t.currentBet;
    postBet(t, seat, Math.min(target, maxTarget) - seat.bet);
    if (raiseSize >= t.minRaise) t.minRaise = raiseSize;
    t.currentBet = Math.max(t.currentBet, seat.bet);
    t.seats.forEach(s => { if (s !== seat && s.inHand && !s.folded && s.stack > 0) s.acted = false; });
    seat.lastAction = seat.stack === 0 ? 'ALL-IN ' + fmt(seat.bet) : 'RAISE ' + fmt(seat.bet);
  } else throw new Error('Azione non valida');
  seat.acted = true;
  if (inHand(t).length <= 1) return showdown(t);
  if (bettingDone(t)) return advance(t);
  t.turn = nextSeatIdx(t, t.seats.indexOf(seat));
  t.turnDeadline = now() + 45000;
  scheduleBots(t); save();
}
/* Bot semplice: chiama spesso, rilancia con mani forti, folda le deboli a rilanci grossi */
function botMove(t, seat) {
  const toCall = t.currentBet - seat.bet;
  const [a, b] = seat.hole;
  const pair = a.r === b.r, high = Math.max(a.r, b.r);
  const strength = pair ? 0.55 + high / 40 : (high - 7) / 14 + (Math.abs(a.r - b.r) === 1 ? 0.08 : 0) + (a.s === b.s ? 0.05 : 0);
  const r = Math.random();
  try {
    if (toCall === 0) {
      if (strength > 0.62 && r < 0.6 && seat.stack > t.minRaise)
        return applyAction(t, seat, 'raise', Math.min(seat.bet + seat.stack, t.currentBet + t.minRaise * 2));
      return applyAction(t, seat, 'check');
    }
    if (strength > 0.75 && r < 0.45 && seat.stack > toCall + t.minRaise)
      return applyAction(t, seat, 'raise', Math.min(seat.bet + seat.stack, t.currentBet + t.minRaise * 2));
    if (strength < 0.25 && toCall > (t.blinds ? t.blinds.big : t.bigBlind) * 3 && r < 0.8)
      return applyAction(t, seat, 'fold');
    return applyAction(t, seat, 'call');
  } catch (e) { try { applyAction(t, seat, toCall > 0 ? 'fold' : 'check'); } catch (_) {} }
}
function scheduleBots(t) {
  setTimeout(() => {
    if (tableById(t.id) !== t || t.status !== 'playing') return;
    if (t.turn >= 0 && t.seats[t.turn] && t.seats[t.turn].isBot && t.stage !== 'showdown' && t.stage !== 'waiting')
      botMove(t, t.seats[t.turn]);
  }, 1400);
}
/* Timeout turno: fold/check automatico dopo 45s (evita tavoli bloccati) */
setInterval(() => {
  db.tables.forEach(t => {
    if (t.status === 'playing' && t.turn >= 0 && t.turnDeadline && now() > t.turnDeadline && !['showdown', 'waiting'].includes(t.stage)) {
      const s = t.seats[t.turn];
      if (s && !s.isBot) { try { applyAction(t, s, (t.currentBet - s.bet) > 0 ? 'fold' : 'check'); } catch (e) {} }
    }
    if (t.status === 'playing' && t.stage === 'showdown' && t.nextHandAt && now() > t.nextHandAt) startHand(t);
  });
}, 3000);

/* ---------- Viste pubbliche (carte altrui nascoste) ---------- */
function publicUser(u) {
  return { id: u.id, username: u.username, isAdmin: !!u.isAdmin, wallet: u.wallet,
    createdAt: u.createdAt, lastLogin: u.lastLogin, playedTables: (u.playedTables || []).length,
    totalEntries: u.totalEntries || 0, totalRebuys: u.totalRebuys || 0 };
}
function publicTable(t, me) {
  const bl = blindsNow(t);
  const nextInSec = (t.startedAt && t.blindMinutes && !t.blindsFrozen && bl.big < (t.blindCap || Infinity))
    ? Math.max(0, Math.round(t.blindMinutes * 60 - ((now() - t.startedAt) / 1000) % (t.blindMinutes * 60))) : null;
  return {
    id: t.id, name: t.name, type: t.type, buyIn: t.buyIn, rebuyAmount: t.rebuyAmount,
    smallBlind: t.smallBlind, bigBlind: t.bigBlind, blindMinutes: t.blindMinutes, blindCap: t.blindCap,
    blindsFrozen: !!t.blindsFrozen, status: t.status, stage: t.stage || 'waiting',
    board: t.board || [], pot: t.pot || 0, currentBet: t.currentBet || 0, minRaise: t.minRaise || 0,
    dealer: t.dealer, turn: t.turn, handNo: t.handNo || 0, message: t.message || '',
    winners: t.winners || [], blinds: bl, nextBlindInSec: nextInSec,
    summary: t.seats.map(s => ({ name: s.name, isBot: !!s.isBot, entries: s.entries, rebuys: s.rebuys,
      totalIn: s.totalIn, stack: s.stack })),
    seats: t.seats.map((s, i) => ({
      idx: i, name: s.name, isBot: !!s.isBot, userId: s.userId || null, stack: s.stack, bet: s.bet,
      folded: !!s.folded, inHand: !!s.inHand, lastAction: s.lastAction || '',
      entries: s.entries, rebuys: s.rebuys, totalIn: s.totalIn,
      hole: (me && s.userId === me.id) || t.showdown ? s.hole : (s.hole && s.hole.length ? [{ hidden: true }, { hidden: true }] : [])
    }))
  };
}
function stateFor(me) {
  return {
    me: me ? publicUser(me) : null,
    tables: db.tables.map(t => publicTable(t, me)),
    requests: me && me.isAdmin ? db.requests.filter(r => r.status === 'pending') : [],
    myRequests: me ? db.requests.filter(r => r.userId === me.id && r.status === 'pending') : [],
    registry: me && me.isAdmin ? db.users.map(publicUser).sort((a, b) => a.createdAt - b.createdAt) : []
  };
}

/* ---------- HTTP / API ---------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function auth(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const uid = db.sessions[token];
  return uid ? userById(uid) : null;
}
function requireAdmin(me) { if (!me || !me.isAdmin) throw new Error('Solo admin'); }
function num(v, def) { const n = Math.floor(Number(v)); return isFinite(n) && n > 0 ? n : def; }

const api = {
  'POST /api/register': (body) => {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 3 || password.length < 6) throw new Error('Nome utente min 3 caratteri, password min 6');
    if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) throw new Error('Nome utente già usato');
    const salt = crypto.randomBytes(16).toString('hex');
    const u = { id: id(), username, salt, pass: hashPass(password, salt),
      isAdmin: db.users.length === 0, /* il primo registrato = admin (davide) */
      wallet: 0, createdAt: now(), lastLogin: now(), playedTables: [], totalEntries: 0, totalRebuys: 0 };
    db.users.push(u);
    const token = crypto.randomBytes(32).toString('hex'); db.sessions[token] = u.id; save();
    return { token, ...stateFor(u) };
  },
  'POST /api/login': (body) => {
    const u = db.users.find(x => x.username.toLowerCase() === String(body.username || '').trim().toLowerCase());
    if (!u || hashPass(String(body.password || ''), u.salt) !== u.pass) throw new Error('Nome utente o password sbagliati');
    u.lastLogin = now();
    const token = crypto.randomBytes(32).toString('hex'); db.sessions[token] = u.id; save();
    return { token, ...stateFor(u) };
  },
  'POST /api/logout': (body, me) => { return { ok: true }; },
  'GET /api/state': (body, me) => stateFor(me),
  'POST /api/rename': (body, me) => {
    const username = String(body.username || '').trim();
    if (username.length < 3) throw new Error('Nome troppo corto');
    if (db.users.some(u => u.id !== me.id && u.username.toLowerCase() === username.toLowerCase())) throw new Error('Nome già usato');
    me.username = username;
    db.tables.forEach(t => t.seats.forEach(s => { if (s.userId === me.id) s.name = username; }));
    save(); return stateFor(me);
  },
  /* Admin: carica fiches illimitate a chiunque (anche a sé) */
  'POST /api/admin/grant': (body, me) => {
    requireAdmin(me);
    const target = userById(body.userId) || me;
    target.wallet += num(body.amount, 0); save(); return stateFor(me);
  },
  'POST /api/request-chips': (body, me) => {
    const amount = num(body.amount, 0);
    if (!amount) throw new Error('Importo non valido');
    db.requests.push({ id: id(), userId: me.id, username: me.username, amount, tableId: body.tableId || null, status: 'pending', at: now() });
    save(); return stateFor(me);
  },
  'POST /api/admin/request-decide': (body, me) => {
    requireAdmin(me);
    const r = db.requests.find(x => x.id === body.requestId && x.status === 'pending');
    if (!r) throw new Error('Richiesta non trovata');
    r.status = body.accept ? 'accepted' : 'refused';
    if (body.accept) { const u = userById(r.userId); if (u) u.wallet += r.amount; }
    save(); return stateFor(me);
  },
  'POST /api/admin/table-create': (body, me) => {
    requireAdmin(me);
    const buyIn = num(body.buyIn, 100000);
    const bigBlind = num(body.bigBlind, Math.max(2, Math.round(buyIn / 100)));
    const t = { id: id(), name: String(body.name || 'Tavolo').slice(0, 40),
      type: body.type === 'cash' ? 'cash' : 'tournament',
      buyIn, rebuyAmount: num(body.rebuyAmount, buyIn),
      smallBlind: Math.min(bigBlind, Math.max(1, num(body.smallBlind, Math.round(bigBlind / 2)))), bigBlind,
      blindMinutes: num(body.blindMinutes, 5), blindCap: num(body.blindCap, bigBlind * 16),
      blindsFrozen: false, status: 'waiting', stage: 'waiting', seats: [], board: [], pot: 0,
      currentBet: 0, minRaise: bigBlind, dealer: null, turn: -1, handNo: 0, startedAt: null,
      blindLevel: 0, message: 'In attesa che l\'admin avvii il tavolo.' };
    db.tables.push(t); save(); return stateFor(me);
  },
  'POST /api/admin/table-delete': (body, me) => {
    requireAdmin(me);
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    t.seats.forEach(s => { if (s.userId) { const u = userById(s.userId); if (u) u.wallet += s.stack + (s.bet || 0); } });
    db.tables = db.tables.filter(x => x.id !== t.id); save(); return stateFor(me);
  },
  'POST /api/admin/table-start': (body, me) => {
    requireAdmin(me);
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    t.status = 'playing'; t.startedAt = now(); t.blindLevel = 0;
    startHand(t); save(); return stateFor(me);
  },
  'POST /api/admin/blinds-freeze': (body, me) => {
    requireAdmin(me);
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    if (!t.blindsFrozen) { t.blindLevel = blindsNow(t).level; t.blindsFrozen = true; }
    else { t.blindsFrozen = false; t.startedAt = now() - (t.blindLevel || 0) * t.blindMinutes * 60000; }
    save(); return stateFor(me);
  },
  'POST /api/admin/add-bot': (body, me) => {
    requireAdmin(me);
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    if (t.seats.length >= 9) throw new Error('Tavolo pieno (9)');
    const n = t.seats.filter(s => s.isBot).length + 1;
    t.seats.push({ userId: null, isBot: true, name: 'Bot ' + n, stack: t.buyIn, bet: 0, totalBet: 0,
      hole: [], folded: true, inHand: false, acted: false, lastAction: '', entries: 1, rebuys: 0, totalIn: t.buyIn });
    save(); return stateFor(me);
  },
  'POST /api/admin/remove-bot': (body, me) => {
    requireAdmin(me);
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    const i = t.seats.map((s, ix) => [s, ix]).filter(([s]) => s.isBot).pop();
    if (i) t.seats.splice(i[1], 1);
    save(); return stateFor(me);
  },
  /* Entrata: stack UGUALE per tutti = buyIn del tavolo, pagato dal portafoglio */
  'POST /api/table-join': (body, me) => {
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    if (t.seats.some(s => s.userId === me.id)) return stateFor(me);
    if (t.seats.length >= 9) throw new Error('Tavolo pieno (9)');
    if (me.wallet < t.buyIn) throw new Error('Fiches insufficienti: chiedile all\'admin dal menu ☰');
    me.wallet -= t.buyIn; me.totalEntries = (me.totalEntries || 0) + 1;
    if (!me.playedTables.includes(t.id)) me.playedTables.push(t.id);
    t.seats.push({ userId: me.id, isBot: false, name: me.username, stack: t.buyIn, bet: 0, totalBet: 0,
      hole: [], folded: true, inHand: false, acted: false, lastAction: '', entries: 1, rebuys: 0, totalIn: t.buyIn });
    save(); return stateFor(me);
  },
  'POST /api/table-leave': (body, me) => {
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    const i = t.seats.findIndex(s => s.userId === me.id);
    if (i >= 0) { me.wallet += t.seats[i].stack; t.seats.splice(i, 1); }
    save(); return stateFor(me);
  },
  /* Rebuy a importo fisso dal portafoglio (counter automatico) */
  'POST /api/table-rebuy': (body, me) => {
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    const s = t.seats.find(x => x.userId === me.id);
    if (!s) throw new Error('Non sei seduto a questo tavolo');
    if (s.inHand && !s.folded && t.stage !== 'showdown' && t.stage !== 'waiting') throw new Error('Rebuy solo tra una mano e l\'altra');
    if (me.wallet < t.rebuyAmount) throw new Error('Fiches insufficienti: chiedile all\'admin dal menu ☰');
    me.wallet -= t.rebuyAmount; s.stack += t.rebuyAmount;
    s.rebuys++; s.totalIn += t.rebuyAmount; me.totalRebuys = (me.totalRebuys || 0) + 1;
    save(); return stateFor(me);
  },
  'POST /api/table-action': (body, me) => {
    const t = tableById(body.tableId); if (!t) throw new Error('Tavolo non trovato');
    const seat = t.seats[t.turn];
    if (!seat || seat.userId !== me.id) throw new Error('Non è il tuo turno');
    applyAction(t, seat, body.action, body.amount);
    save(); return stateFor(me);
  }
};

/* --- File incorporati (versione monofile, niente cartella public) --- */
const INDEX_HTML = "<!DOCTYPE html>\n<html lang=\"it\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<title>Poker Amici</title>\n<meta name=\"theme-color\" content=\"#14532d\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<link rel=\"apple-touch-icon\" href=\"/icons/icon-192.png\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<style>\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nbody{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#20242a;color:#f3f4f6}\nbutton{font:inherit;cursor:pointer;border:0;border-radius:10px;padding:10px 14px;background:#374151;color:#fff}\nbutton:disabled{opacity:.45;cursor:default}\ninput,select{font:inherit;padding:10px;border-radius:10px;border:1px solid #4b5563;background:#111827;color:#fff;width:100%}\nlabel{font-size:13px;color:#d1d5db;display:block;margin:8px 0 4px}\n.card{background:#2b3038;border-radius:16px;padding:16px;margin:12px}\nh1,h2{margin:6px 0}\n.small{font-size:13px;color:#cbd5e1}.gold{color:#f5c542;font-weight:700}\n.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.grow{flex:1}\n#auth{max-width:420px;margin:8vh auto;padding:16px}\n#installBar{display:none;background:#14532d;padding:10px 14px;gap:10px;align-items:center}\n#menuBtn{position:fixed;top:calc(10px + env(safe-area-inset-top));right:12px;z-index:60;background:#b91c1c;font-weight:700;box-shadow:0 4px 14px #0008}\n#menuOverlay{position:fixed;inset:0;background:#000a;z-index:70;display:none}\n#menuPanel{position:absolute;top:0;right:0;height:100%;width:min(92vw,380px);background:#1f2937;overflow:auto;padding:16px}\n#menuPanel h3{margin:18px 0 6px}\n.notif{background:#7f1d1d;border:1px solid #ef4444;border-radius:12px;padding:10px;margin:8px 0}\ntable.sum{width:100%;border-collapse:collapse;font-size:14px}\ntable.sum td,table.sum th{padding:6px 4px;border-bottom:1px solid #374151;text-align:left}\n/* Tavolo */\n#tableView{display:none;height:100dvh;flex-direction:column;background:radial-gradient(ellipse at center,#3a4048,#20242a 75%);overflow:hidden}\n#topBar{display:flex;justify-content:space-between;padding:10px 64px 0 14px;font-size:13px;color:#e5e7eb}\n#feltWrap{flex:1;position:relative;margin:6px}\n#felt{position:absolute;inset:4% 2%;background:radial-gradient(ellipse at center,#1d7a3a,#14532d 70%);border:14px solid #111;border-radius:50%/50%;box-shadow:inset 0 0 60px #0009,0 10px 30px #0008}\n#board{position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);text-align:center;z-index:3}\n#pot{font-weight:800;text-shadow:0 2px 4px #000;margin-bottom:6px}\n#boardCards{display:flex;gap:5px;justify-content:center}\n.pcard{width:44px;height:62px;background:#fff;color:#111;border-radius:6px;display:flex;flex-direction:column;align-items:center;justify-content:center;font-weight:800;font-size:18px;line-height:1;box-shadow:0 3px 8px #0007}.pcard.deal{animation:deal .35s ease both}\n.pcard.red{color:#dc2626}.pcard.back{background:repeating-linear-gradient(45deg,#991b1b,#991b1b 6px,#7f1d1d 6px,#7f1d1d 12px);color:transparent}\n@keyframes deal{from{transform:translateY(-18px) rotateY(90deg);opacity:0}to{transform:none;opacity:1}}\n.seat{position:absolute;transform:translate(-50%,-50%);z-index:4;text-align:center;width:104px}\n.plate{background:#000c;border:1px solid #6b7280;border-radius:9px;padding:4px 6px;font-size:12px}\n.plate b{display:block;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.seat.turn .plate{border-color:#f5c542;box-shadow:0 0 0 2px #f5c542,0 0 18px #f5c54288}\n.seat.folded{opacity:.45}\n.seat .act{font-size:11px;color:#fde68a;font-weight:700;min-height:14px;text-shadow:0 1px 3px #000}\n.seat .mini{display:flex;gap:3px;justify-content:center;margin-bottom:2px}\n.seat .mini .pcard{width:26px;height:37px;font-size:12px;border-radius:4px}\n.dealerBtn{display:inline-block;background:#f5c542;color:#111;border-radius:50%;width:18px;height:18px;line-height:18px;font-weight:800;font-size:11px}\n#heroCards{display:flex;gap:6px;justify-content:center;padding:2px;min-height:70px}\n#heroCards .pcard{width:52px;height:74px;font-size:22px}\n#actions{padding:8px 10px calc(10px + env(safe-area-inset-bottom));background:#111827cc}\n#actionBtns{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}\n#actionBtns button{background:linear-gradient(#dc2626,#991b1b);font-weight:800;font-size:17px;padding:16px 6px;border-radius:12px}\n#raiseRow{display:none;gap:8px;align-items:center;margin-top:8px}\n#raiseRow input[type=range]{flex:1;padding:0}\n.preset{background:#7f1d1d;padding:8px 10px;font-weight:700}\n#msg{text-align:center;padding:4px 10px;font-size:14px;min-height:22px}\n@media (orientation:landscape){\n  #felt{inset:2% 6%} #heroCards{min-height:56px} #heroCards .pcard{width:42px;height:60px}\n  #actions{display:flex;gap:10px;align-items:center} #actionBtns{flex:1} #raiseRow{flex:1;margin:0}\n}\n</style>\n</head>\n<body>\n<div id=\"installBar\"><span class=\"grow\">Installa Poker Amici sulla schermata Home</span><button id=\"installBtn\">Installa</button><button id=\"installX\">✕</button></div>\n\n<section id=\"auth\">\n  <h1>♠️ Poker Amici</h1>\n  <p class=\"small\">Texas Hold'em con <b>fiches virtuali</b> tra amici. Niente soldi veri.<br>\n  Il <b>primo</b> che si registra diventa admin: registrati tu per primo, davide.</p>\n  <div class=\"card\" style=\"margin:0\">\n    <label>Nome utente</label><input id=\"u\" autocomplete=\"username\">\n    <label>Password</label><input id=\"p\" type=\"password\" autocomplete=\"current-password\">\n    <div class=\"row\" style=\"margin-top:14px\">\n      <button id=\"loginBtn\" class=\"grow\" style=\"background:#b91c1c;font-weight:700\">Accedi</button>\n      <button id=\"regBtn\" class=\"grow\">Registrati</button>\n    </div>\n    <button id=\"bioBtn\" style=\"width:100%;margin-top:10px;display:none\">🔐 Accedi con Face ID / impronta</button>\n    <p id=\"authErr\" class=\"small\" style=\"color:#fca5a5\"></p>\n    <p class=\"small\">Su iPhone: Condividi → <b>Aggiungi alla schermata Home</b>. Su Android: menu ⋮ → <b>Installa app</b>.</p>\n  </div>\n</section>\n\n<section id=\"lobby\" style=\"display:none;padding-bottom:30px\">\n  <div class=\"card\">\n    <h2>Lobby</h2>\n    <div id=\"meInfo\"></div>\n    <div id=\"reqNotifs\"></div>\n  </div>\n  <div id=\"tables\"></div>\n  <div id=\"adminBox\"></div>\n</section>\n\n<section id=\"tableView\">\n  <div id=\"topBar\"><span id=\"sessionInfo\"></span><span id=\"blindInfo\"></span></div>\n  <div id=\"feltWrap\"><div id=\"felt\"></div><div id=\"board\"><div id=\"pot\"></div><div id=\"boardCards\"></div></div><div id=\"seats\"></div></div>\n  <div id=\"msg\"></div>\n  <div id=\"heroCards\"></div>\n  <div id=\"actions\">\n    <div id=\"actionBtns\">\n      <button id=\"foldBtn\">Fold</button><button id=\"callBtn\">Check</button><button id=\"raiseBtn\">Raise</button>\n    </div>\n    <div id=\"raiseRow\">\n      <button class=\"preset\" data-preset=\"min\">Min</button>\n      <button class=\"preset\" data-preset=\"half\">½ Pot</button>\n      <button class=\"preset\" data-preset=\"pot\">Pot</button>\n      <button class=\"preset\" data-preset=\"max\">Max</button>\n      <input type=\"range\" id=\"raiseRange\"><b id=\"raiseVal\"></b>\n    </div>\n  </div>\n</section>\n\n<button id=\"menuBtn\" style=\"display:none\">☰ Menu</button>\n<div id=\"menuOverlay\"><div id=\"menuPanel\"></div></div>\n\n<script>\nconst $=id=>document.getElementById(id);\nconst fmt=n=>Number(n||0).toLocaleString('it-IT');\nlet token=localStorage.getItem('pokerToken')||'';\nlet S=null, currentTable=null, raiseTo=0, sessionStart=Date.now();\nconst SUITS=['♣','♦','♥','♠'], RLAB={11:'J',12:'Q',13:'K',14:'A'};\n/* Animazione carte: flip SOLO la prima volta che una carta appare in una mano.\n   Il polling (1,2s) ridisegna il tavolo: senza questo controllo ogni carta\n   ricreata nel DOM rigiocherebbe l'animazione in continuazione.\n   Chiave = tavolo:mano:zona:strada:posizione:carta. */\nconst seenCards=new Set(); const seenHandByTable={};\nfunction cardKey(t,zone,street,i,c){\n  return [t.id,t.handNo||0,zone,street,i,c&&c.hidden?'back':(c?c.r+'-'+c.s:'')].join(':');\n}\nfunction pruneSeenCards(t){\n  const hand=t.handNo||0;\n  if(seenHandByTable[t.id]!==hand){\n    seenHandByTable[t.id]=hand;\n    for(const k of seenCards) if(k.startsWith(t.id+':')) seenCards.delete(k);\n  }\n}\nfunction cardHtml(c,delay,key){ if(!c) return '';\n  const isNew=!!key&&!seenCards.has(key);\n  if(key) seenCards.add(key);\n  const deal=isNew?' deal':'';\n  const style=isNew?` style=\"animation-delay:${delay||0}ms\"`:'';\n  if(c.hidden) return `<div class=\"pcard back${deal}\"${style}>🂠</div>`;\n  const red=(c.s===1||c.s===2)?' red':'';\n  return `<div class=\"pcard${red}${deal}\"${style}><span>${RLAB[c.r]||c.r}</span><span>${SUITS[c.s]}</span></div>`;\n}\nasync function api(path,body){\n  const r=await fetch(path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},\n    body:body?JSON.stringify(body):undefined});\n  const j=await r.json().catch(()=>({}));\n  if(!r.ok) throw new Error(j.error||'Errore');\n  return j;\n}\nasync function refresh(){ if(!token) return;\n  try{ S=await api('/api/state'); render(); }catch(e){ if(/Accedi/.test(e.message)){token='';localStorage.removeItem('pokerToken');render();} }\n}\nsetInterval(refresh,1200);\nfunction myTable(){ return S&&S.tables.find(t=>t.id===currentTable); }\nfunction mySeat(t){ return t&&S.me&&t.seats.find(s=>s.userId===S.me.id); }\n\n/* ---------- Auth + biometria (sblocco sul telefono) ---------- */\nasync function doAuth(path){\n  $('authErr').textContent='';\n  try{\n    const j=await api(path,{username:$('u').value,password:$('p').value});\n    token=j.token; localStorage.setItem('pokerToken',token); S=j; sessionStart=Date.now(); render();\n    offerBiometric();\n  }catch(e){ $('authErr').textContent=e.message; }\n}\n$('loginBtn').onclick=()=>doAuth('/api/login');\n$('regBtn').onclick=()=>doAuth('/api/register');\nfunction b64(buf){return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}\nfunction ub64(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';return Uint8Array.from(atob(s),c=>c.charCodeAt(0));}\nasync function offerBiometric(){\n  if(!window.PublicKeyCredential || localStorage.getItem('pokerCredId')) return;\n  if(!confirm('Vuoi attivare l\\'accesso con Face ID / impronta su questo telefono?')) return;\n  try{\n    const cred=await navigator.credentials.create({publicKey:{\n      challenge:crypto.getRandomValues(new Uint8Array(32)),\n      rp:{name:'Poker Amici'}, user:{id:new TextEncoder().encode(S.me.id),name:S.me.username,displayName:S.me.username},\n      pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],\n      authenticatorSelection:{authenticatorAttachment:'platform',userVerification:'required'},\n      timeout:60000}});\n    localStorage.setItem('pokerCredId',b64(cred.rawId));\n    alert('Biometria attivata: la prossima volta entra con Face ID / impronta.');\n  }catch(e){ alert('Biometria non attivata su questo dispositivo: userai nome utente e password.'); }\n}\nif(localStorage.getItem('pokerCredId') && token) $('bioBtn').style.display='block';\n$('bioBtn').onclick=async()=>{\n  try{\n    await navigator.credentials.get({publicKey:{\n      challenge:crypto.getRandomValues(new Uint8Array(32)),\n      allowCredentials:[{type:'public-key',id:ub64(localStorage.getItem('pokerCredId'))}],\n      userVerification:'required',timeout:60000}});\n    await refresh();\n  }catch(e){ $('authErr').textContent='Biometria non riuscita: accedi con nome utente e password.'; }\n};\n\n/* ---------- Render ---------- */\nfunction render(){\n  const logged=!!(S&&S.me);\n  $('auth').style.display=logged?'none':'block';\n  $('menuBtn').style.display=logged?'block':'none';\n  const t=myTable();\n  $('tableView').style.display=(logged&&t)?'flex':'none';\n  $('lobby').style.display=(logged&&!t)?'block':'none';\n  if(!logged) return;\n  const ae=document.activeElement, editing=ae&&/INPUT|SELECT|TEXTAREA/.test(ae.tagName)&&!$('tableView').contains(ae); if(!editing) renderLobby(); if(t) renderTable(t);\n  if($('menuOverlay').style.display==='block'&&!editing) renderMenu();\n}\nfunction renderLobby(){\n  const me=S.me;\n  $('meInfo').innerHTML=`Ciao <b>${esc(me.username)}</b>${me.isAdmin?' 👑 admin (budget illimitato)':''}<br>\n    Portafoglio: <span class=\"gold\">${fmt(me.wallet)} fiches</span>\n    ${me.wallet===0&&!me.isAdmin?'<br><span class=\"small\">Chiedi le fiches all\\'admin dal menu ☰</span>':''}`;\n  $('reqNotifs').innerHTML=(S.requests||[]).map(r=>`<div class=\"notif\">🔔 <b>${esc(r.username)}</b> vuole caricare <b>${fmt(r.amount)}</b> fiches\n    <div class=\"row\" style=\"margin-top:8px\"><button onclick=\"decide('${r.id}',true)\" style=\"background:#15803d\">Accetta</button>\n    <button onclick=\"decide('${r.id}',false)\">Rifiuta</button></div></div>`).join('');\n  $('tables').innerHTML='<div class=\"card\"><h2>Tavoli</h2>'+(S.tables.length?S.tables.map(t=>{\n    const seated=mySeat(t);\n    return `<div style=\"border-bottom:1px solid #4b5563;padding:10px 0\">\n      <b>${esc(t.name)}</b> · ${t.type==='cash'?'Cash':'Torneo'} · entrata <b>${fmt(t.buyIn)}</b> · rebuy ${fmt(t.rebuyAmount)}<br>\n      <span class=\"small\">Bui ${fmt(t.blinds.small)}/${fmt(t.blinds.big)} ogni ${t.blindMinutes} min (max ${fmt(t.blindCap)}) ·\n      ${t.seats.length} seduti · ${t.status==='playing'?'in partita':'in attesa di avvio admin'}</span>\n      <div class=\"row\" style=\"margin-top:8px\">\n        ${seated?`<button onclick=\"openTable('${t.id}')\" style=\"background:#b91c1c;font-weight:700\">Entra al tavolo</button>`\n                :`<button onclick=\"joinTable('${t.id}')\">Siediti (${fmt(t.buyIn)})</button>`}\n        ${me.isAdmin&&t.status!=='playing'?`<button onclick=\"act('/api/admin/table-start',{tableId:'${t.id}'})\">▶ Avvia</button>`:''}\n        ${me.isAdmin?`<button onclick=\"if(confirm('Eliminare il tavolo? Stack rimborsati.'))act('/api/admin/table-delete',{tableId:'${t.id}'})\">Elimina</button>`:''}\n      </div></div>`;}).join(''):'<p class=\"small\">Nessun tavolo: '+(me.isAdmin?'creane uno qui sotto.':'aspetta che l\\'admin ne crei uno.')+'</p>')+'</div>';\n  $('adminBox').innerHTML=me.isAdmin?`<div class=\"card\"><h2>👑 Admin</h2>\n    <h3>Nuovo tavolo</h3>\n    <label>Nome</label><input id=\"ntName\" value=\"Torneo amici\">\n    <label>Tipo</label><select id=\"ntType\"><option value=\"tournament\">Torneo</option><option value=\"cash\">Cash game</option></select>\n    <label>Entrata (stack uguale per tutti)</label><input id=\"ntBuy\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"100.000\">\n    <label>Rebuy</label><input id=\"ntRebuy\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"100.000\">\n    <label>Buio piccolo iniziale</label><input id=\"ntSB\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" value=\"500\" data-auto=\"1\" oninput=\"this.dataset.auto='0'\" onblur=\"fmtBlur(this)\">\n    <label>Buio grande iniziale</label><input id=\"ntBB\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" value=\"1.000\" onblur=\"fmtBlur(this);syncSB()\">\n    <label>Bui raddoppiano ogni (minuti)</label><input id=\"ntMin\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"5\">\n    <label>Limite massimo buio grande</label><input id=\"ntCap\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"10.000\">\n    <button style=\"margin-top:12px;background:#b91c1c;font-weight:700\" onclick=\"createTable()\">Crea tavolo</button>\n    <h3>Carica fiches a un giocatore</h3>\n    <label>Giocatore</label><select id=\"grantUser\">${S.registry.map(u=>`<option value=\"${u.id}\">${esc(u.username)}</option>`).join('')}</select>\n    <label>Importo</label><input id=\"grantAmt\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"100.000\">\n    <button style=\"margin-top:10px\" onclick=\"grant()\">Carica fiches</button>\n    <h3>Giocatori e registrazioni (${S.registry.length})</h3>\n    <table class=\"sum\"><tr><th>Nome utente</th><th>Registrato</th><th>Giocato</th><th>Entrate/Rebuy</th><th>Portafoglio</th></tr>\n    ${S.registry.map(u=>`<tr><td>${esc(u.username)}${u.isAdmin?' 👑':''}</td>\n      <td>${new Date(u.createdAt).toLocaleDateString('it-IT')}</td>\n      <td>${u.playedTables?u.playedTables+' tavoli':'mai'}</td>\n      <td>${u.totalEntries} / ${u.totalRebuys}</td><td>${fmt(u.wallet)}</td></tr>`).join('')}</table>\n    <p class=\"small\">Le registrazioni si segnano da sole appena chi ha il link si registra; se cambiano nome utente, qui si aggiorna in automatico.</p>\n  </div>`:'';\n}\nfunction esc(s){return String(s||'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}\nfunction parseAmt(id){return Math.floor(Number(String($(id).value).replace(/[.\\s]/g,''))||0);}\nasync function act(path,body){ try{ S=await api(path,body||{}); render(); }catch(e){ alert(e.message); } }\nwindow.act=act;\nwindow.decide=(id,accept)=>act('/api/admin/request-decide',{requestId:id,accept});\nwindow.joinTable=async id=>{ await act('/api/table-join',{tableId:id}); if(mySeat(myTableById(id))) openTable(id); };\nfunction myTableById(id){return S.tables.find(t=>t.id===id);}\nwindow.openTable=id=>{currentTable=id;sessionStart=Date.now();render();};\nwindow.createTable=()=>act('/api/admin/table-create',{name:$('ntName').value,type:$('ntType').value,\n  buyIn:parseAmt('ntBuy'),rebuyAmount:parseAmt('ntRebuy'),smallBlind:parseAmt('ntSB'),bigBlind:parseAmt('ntBB'),\n  blindMinutes:parseAmt('ntMin'),blindCap:parseAmt('ntCap')});\nwindow.grant=()=>act('/api/admin/grant',{userId:$('grantUser').value,amount:parseAmt('grantAmt')});\n\n/* ---------- Tavolo ---------- */\nconst POS=[[50,92],[14,80],[6,50],[14,20],[50,8],[86,20],[94,50],[86,80],[50,92]];\nfunction renderTable(t){\n  pruneSeenCards(t);\n  const me=S.me, seat=mySeat(t);\n  const mins=Math.floor((Date.now()-sessionStart)/60000), secs=Math.floor((Date.now()-sessionStart)/1000)%60;\n  $('sessionInfo').textContent='Session: '+mins+':'+String(secs).padStart(2,'0')+' · '+t.name;\n  $('blindInfo').textContent='Bui '+fmt(t.blinds.small)+'/'+fmt(t.blinds.big)+\n    (t.nextBlindInSec!=null?' · prossimo tra '+Math.floor(t.nextBlindInSec/60)+':'+String(t.nextBlindInSec%60).padStart(2,'0'):' · bui fermi');\n  $('pot').textContent=t.pot?'Pot: '+fmt(t.pot):'';\n  $('boardCards').innerHTML=t.board.map((c,i)=>cardHtml(c,i<3?i*180:0,cardKey(t,'board',i<3?'flop':i===3?'turn':'river',i,c))).join('');\n  $('msg').textContent=t.message||'';\n  // ruota i posti: io in basso\n  const myIdx=seat?seat.idx:0, n=t.seats.length;\n  $('seats').innerHTML=t.seats.map(s=>{\n    const rel=(s.idx-myIdx+n)%Math.max(n,1);\n    const pos=POS[Math.min(rel,8)]||[50,50];\n    const isMe=seat&&s.idx===seat.idx;\n    return `<div class=\"seat ${t.turn===s.idx?'turn':''} ${s.folded?'folded':''}\" style=\"left:${pos[0]}%;top:${pos[1]}%\">\n      <div class=\"mini\">${isMe?'':(s.hole||[]).map((c,i)=>cardHtml(c,i*150,cardKey(t,'seat'+s.idx,'hole',i,c))).join('')}</div>\n      <div class=\"plate\"><b>${esc(s.name)}${s.isBot?' 🤖':''} ${t.dealer===s.idx?'<span class=\"dealerBtn\">D</span>':''}</b>${fmt(s.stack)}${s.bet?' · punta '+fmt(s.bet):''}</div>\n      <div class=\"act\">${esc(s.lastAction||'')}</div></div>`;\n  }).join('');\n  $('heroCards').innerHTML=seat?(seat.hole||[]).map((c,i)=>cardHtml(c,i*200,cardKey(t,'hero','hole',i,c))).join(''):'';\n  const myTurn=seat&&t.turn===seat.idx&&t.status==='playing';\n  const toCall=seat?Math.max(0,t.currentBet-seat.bet):0;\n  $('foldBtn').disabled=!myTurn; $('callBtn').disabled=!myTurn; $('raiseBtn').disabled=!myTurn||(seat&&seat.stack<=toCall);\n  $('callBtn').textContent=toCall>0?('Call '+fmt(Math.min(toCall,seat.stack))):'Check';\n  const minRaiseTo=seat?Math.min(seat.bet+seat.stack,t.currentBet+Math.max(t.minRaise,t.blinds.big)):0;\n  const maxRaiseTo=seat?seat.bet+seat.stack:0;\n  if(myTurn&&seat.stack>toCall){\n    $('raiseRow').style.display='flex';\n    const r=$('raiseRange'); r.min=minRaiseTo; r.max=maxRaiseTo; r.step=Math.max(1,t.blinds.small);\n    if(raiseTo<minRaiseTo||raiseTo>maxRaiseTo) raiseTo=minRaiseTo;\n    r.value=raiseTo; $('raiseVal').textContent=fmt(raiseTo);\n    $('raiseBtn').innerHTML='Raise To<br>'+fmt(raiseTo);\n  } else { $('raiseRow').style.display='none'; $('raiseBtn').textContent='Raise'; }\n  window._t=t; window._seat=seat; window._toCall=toCall;\n}\n$('raiseRange').oninput=e=>{raiseTo=+e.target.value;$('raiseVal').textContent=fmt(raiseTo);$('raiseBtn').innerHTML='Raise To<br>'+fmt(raiseTo);};\ndocument.querySelectorAll('.preset').forEach(b=>b.onclick=()=>{\n  const t=window._t,seat=window._seat; if(!t||!seat)return;\n  const max=seat.bet+seat.stack, min=Math.min(max,t.currentBet+Math.max(t.minRaise,t.blinds.big));\n  raiseTo=b.dataset.preset==='min'?min:b.dataset.preset==='max'?max:\n    Math.min(max,Math.max(min,t.currentBet+Math.round(t.pot*(b.dataset.preset==='half'?0.5:1))));\n  $('raiseRange').value=raiseTo;$('raiseRange').dispatchEvent(new Event('input'));\n});\n$('foldBtn').onclick=()=>act('/api/table-action',{tableId:currentTable,action:'fold'});\n$('callBtn').onclick=()=>act('/api/table-action',{tableId:currentTable,action:window._toCall>0?'call':'check'});\n$('raiseBtn').onclick=()=>act('/api/table-action',{tableId:currentTable,action:'raise',amount:raiseTo});\n\n/* ---------- Menu tre lineette (sempre, anche in partita) ---------- */\n$('menuBtn').onclick=()=>{ $('menuOverlay').style.display='block'; renderMenu(); };\n$('menuOverlay').onclick=e=>{ if(e.target.id==='menuOverlay') $('menuOverlay').style.display='none'; };\nfunction renderMenu(){\n  const me=S.me,t=myTable(),seat=mySeat(t);\n  const pending=(S.requests||[]).length;\n  $('menuPanel').innerHTML=`\n   <div class=\"row\"><h2 class=\"grow\">☰ ${esc(me.username)}${me.isAdmin?' 👑':''}</h2>\n   <button onclick=\"document.getElementById('menuOverlay').style.display='none'\">✕</button></div>\n   <p>Portafoglio: <span class=\"gold\">${fmt(me.wallet)} fiches</span></p>\n   ${t?`<h3>Tavolo: ${esc(t.name)}</h3>\n     <p class=\"small\">Bui attuali <b>${fmt(t.blinds.small)}/${fmt(t.blinds.big)}</b> (livello ${t.blinds.level+1})<br>\n     ${t.nextBlindInSec!=null?'Prossimo aumento tra <b>'+Math.floor(t.nextBlindInSec/60)+' min '+ (t.nextBlindInSec%60)+' sec</b>':'Bui fermi al limite / congelati'}<br>\n     Entrata ${fmt(t.buyIn)} · rebuy ${fmt(t.rebuyAmount)}</p>\n     ${seat&&seat.stack===0?'<p class=\"notif\">Hai finito le fiches: fai rebuy o richiedile all\\'admin qui sotto.</p>':''}\n     <div class=\"row\">\n       ${seat?`<button onclick=\"act('/api/table-rebuy',{tableId:'${t.id}'})\">Rebuy ${fmt(t.rebuyAmount)}</button>`:''}\n       <button onclick=\"currentTable=null;document.getElementById('menuOverlay').style.display='none';render()\">Lobby</button>\n       ${seat?`<button onclick=\"if(confirm('Lasciare il tavolo? Lo stack torna nel portafoglio.')){act('/api/table-leave',{tableId:'${t.id}'});currentTable=null;}\">Lascia tavolo</button>`:''}\n     </div>\n     <h3>Riepilogo entrate e rebuy</h3>\n     <table class=\"sum\"><tr><th>Giocatore</th><th>Entrata + rebuy</th><th>Totale fiches</th></tr>\n     ${t.summary.map(s=>`<tr><td>${esc(s.name)}${s.isBot?' 🤖':''}</td><td>${s.entries} entrata + ${s.rebuys} rebuy</td><td>${fmt(s.totalIn)}</td></tr>`).join('')}\n     <tr><td><b>Totale tavolo</b></td><td></td><td><b>${fmt(t.summary.reduce((a,s)=>a+s.totalIn,0))}</b></td></tr></table>`\n   :''}\n   <h3>Richiedi fiches all'admin</h3>\n   <div class=\"row\"><input id=\"reqAmt\" class=\"num\" type=\"text\" inputmode=\"numeric\" pattern=\"[0-9.]*\" autocomplete=\"off\" onblur=\"fmtBlur(this)\" value=\"100.000\" class=\"grow\">\n   <button onclick=\"act('/api/request-chips',{amount:parseAmt('reqAmt'),tableId:currentTable})\">Richiedi</button></div>\n   ${(S.myRequests||[]).length?'<p class=\"small\">Richiesta in attesa di risposta dell\\'admin…</p>':''}\n   ${me.isAdmin?`<h3>👑 Comandi admin</h3>\n     ${pending?`<p class=\"notif\">🔔 ${pending} richieste fiches in attesa (vedi lobby)</p>`:''}\n     ${t?`<div class=\"row\">\n       <button onclick=\"act('/api/admin/add-bot',{tableId:'${t.id}'})\">+ Bot di prova</button>\n       <button onclick=\"act('/api/admin/remove-bot',{tableId:'${t.id}'})\">− Bot</button>\n       ${t.status!=='playing'?`<button onclick=\"act('/api/admin/table-start',{tableId:'${t.id}'})\">▶ Avvia tavolo</button>`:''}\n       <button onclick=\"act('/api/admin/blinds-freeze',{tableId:'${t.id}'})\">${t.blindsFrozen?'Riprendi aumento bui':'Ferma aumento bui'}</button>\n       <button onclick=\"if(confirm('Eliminare il tavolo?')){act('/api/admin/table-delete',{tableId:'${t.id}'});currentTable=null;}\">Elimina tavolo</button>\n     </div>`:''}\n     <p class=\"small\">Budget illimitato: carica fiches ai giocatori dalla lobby. Registrazioni e chi ha giocato: sezione in lobby.</p>`:''}\n   <h3>Account</h3>\n   <div class=\"row\"><input id=\"newName\" value=\"${esc(me.username)}\" class=\"grow\">\n   <button onclick=\"act('/api/rename',{username:document.getElementById('newName').value})\">Cambia nome</button></div>\n   <div class=\"row\" style=\"margin-top:10px\">\n     <button onclick=\"offerBiometric()\">🔐 Attiva Face ID / impronta</button>\n     <button onclick=\"localStorage.removeItem('pokerToken');token='';S=null;currentTable=null;document.getElementById('menuOverlay').style.display='none';render()\">Esci</button>\n   </div>\n   <p class=\"small\">Fiches virtuali, nessun soldo vero.</p>`;\n}\nfunction fmtBlur(el){const v=Math.floor(Number(String(el.value).replace(/[.\\s]/g,''))||0); el.value=v?fmt(v):'';} function syncSB(){const bb=parseAmt('ntBB'),sb=$('ntSB'); if(bb&&(!sb.value||sb.dataset.auto==='1')){sb.value=fmt(Math.max(1,Math.round(bb/2)));sb.dataset.auto='1';}} window.fmtBlur=fmtBlur; window.syncSB=syncSB; window.parseAmt=parseAmt; window.offerBiometric=offerBiometric;\n\n/* ---------- PWA install ---------- */\nlet deferredInstall=null;\nwindow.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstall=e;$('installBar').style.display='flex';});\n$('installBtn').onclick=async()=>{ if(deferredInstall){deferredInstall.prompt();await deferredInstall.userChoice;$('installBar').style.display='none';} };\n$('installX').onclick=()=>$('installBar').style.display='none';\nif('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{});\nrefresh().then(render);\n</script>\n</body>\n</html>\n";
const MANIFEST = "{\"background_color\":\"#20242a\",\"description\":\"Texas Hold'em con fiches virtuali tra amici\",\"display\":\"standalone\",\"icons\":[{\"purpose\":\"any\",\"sizes\":\"192x192\",\"src\":\"/icons/icon-192.png\",\"type\":\"image/png\"},{\"purpose\":\"any\",\"sizes\":\"512x512\",\"src\":\"/icons/icon-512.png\",\"type\":\"image/png\"},{\"purpose\":\"maskable\",\"sizes\":\"512x512\",\"src\":\"/icons/icon-maskable-512.png\",\"type\":\"image/png\"}],\"lang\":\"it\",\"name\":\"Poker Amici\",\"orientation\":\"any\",\"scope\":\"/\",\"short_name\":\"Poker Amici\",\"start_url\":\"/\",\"theme_color\":\"#14532d\"}";
const SW_JS = "const CACHE = 'poker-amici-v1';\nconst SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];\nself.addEventListener('install', e => {\n  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));\n});\nself.addEventListener('activate', e => {\n  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));\n});\nself.addEventListener('fetch', e => {\n  const url = new URL(e.request.url);\n  // API: sempre rete (stato condiviso in tempo reale)\n  if (url.pathname.startsWith('/api/')) return;\n  if (e.request.method !== 'GET') return;\n  e.respondWith(\n    fetch(e.request).then(res => {\n      const copy = res.clone();\n      caches.open(CACHE).then(c => c.put(e.request, copy));\n      return res;\n    }).catch(() => caches.match(e.request).then(r => r || caches.match('/index.html')))\n  );\n});\n";
const ICONS = {"icon-192.png": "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", "icon-512.png": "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", "icon-maskable-512.png": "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"};
const STATIC = {
  '/': [INDEX_HTML, 'text/html; charset=utf-8'],
  '/index.html': [INDEX_HTML, 'text/html; charset=utf-8'],
  '/manifest.webmanifest': [MANIFEST, 'application/manifest+json'],
  '/sw.js': [SW_JS, 'text/javascript'],
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const key = req.method + ' ' + url.pathname;
  if (url.pathname.startsWith('/api/')) {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch (e) {}
      const me = auth(req);
      const open = ['POST /api/register', 'POST /api/login'];
      try {
        if (!api[key]) return send(res, 404, { error: 'Non trovato' });
        if (!me && !open.includes(key)) return send(res, 401, { error: 'Accedi prima' });
        send(res, 200, api[key](body, me));
      } catch (e) { send(res, 400, { error: e.message }); }
    });
    return;
  }
  if (url.pathname.startsWith('/icons/')) {
    const name = url.pathname.slice(7);
    if (ICONS[name]) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(Buffer.from(ICONS[name], 'base64'));
    }
  }
  const entry = STATIC[url.pathname] || STATIC['/'];
  res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': url.pathname === '/sw.js' ? 'no-cache' : 'no-cache' });
  res.end(entry[0]);
});
loadRemote().finally(() => {
  server.listen(PORT, () => console.log('Poker Amici su http://localhost:' + PORT));
});
