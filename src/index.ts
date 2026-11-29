// RED HUB PRIVATE LUDO TEST — NOT a replacement for the live Supabase API.
// No user identity claims, premium access, or old database records are imported.
const COLORS = ['RED', 'YELLOW'];
const ROOM_TTL = 24 * 60 * 60 * 1000;
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const json = (value, status = 200, extra = {}) => Response.json(value, {status, headers: {...headers, ...extra}});
const fail = (reason, status = 400) => json({ok: false, reason}, status);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
function reject(reason) { throw new Error(reason); }
export function initialState() {
  const positions = {};
  for (const c of COLORS) for (let i = 1; i <= 4; i++) positions[`${c}_${i}`] = -1;
  return {positions, current: 'RED', phase: 'READY', options: [], pending: 0,
    lastRoll: 0, sixes: 0, openingLeft: 3, firstDone: {RED: false, YELLOW: false},
    snapshot: {...positions}, rollCount: 0, winner: null};
}
function nextTurn(s) {
  s.firstDone[s.current] = true;
  s.current = s.current === 'RED' ? 'YELLOW' : 'RED';
  s.phase = 'READY'; s.pending = 0; s.options = []; s.sixes = 0;
  s.openingLeft = s.firstDone[s.current] ? 1 : 3; s.snapshot = {...s.positions};
}
function cell(color, position) {
  if (position < 0 || position > 50) return null;
  return (((color === 'RED' ? 2 : 28) - 1 + position) % 52) + 1;
}
const safe = new Set([2, 10, 15, 23, 28, 36, 41, 49]);
function complete(s, value, captured = false) {
  s.pending = 0; s.options = [];
  if (s.phase === 'OVER') return;
  if (value === 6 || captured) {
    if (value !== 6) s.sixes = 0;
    s.openingLeft = 1; s.phase = 'READY'; return;
  }
  if (!s.firstDone[s.current] && s.openingLeft > 1 &&
      !Object.keys(s.positions).some(k => k.startsWith(s.current + '_') && s.positions[k] >= 0)) {
    s.openingLeft--; s.sixes = 0; s.phase = 'READY'; return;
  }
  nextTurn(s);
}
export function moveState(input, token) {
  const s = structuredClone(input);
  if (s.phase !== 'CHOOSE' || !s.options.includes(token)) reject('ILLEGAL_TOKEN');
  const color = s.current, value = s.pending, from = s.positions[token];
  const to = from < 0 ? 0 : from + value;
  const event = {kind: 'move', color, token, from, to, value, captured: []};
  s.positions[token] = to;
  const landing = cell(color, to);
  if (landing !== null && !safe.has(landing)) {
    for (const other of Object.keys(s.positions)) {
      const oc = other.split('_')[0];
      if (oc !== color && cell(oc, s.positions[other]) === landing) {
        s.positions[other] = -1; event.captured.push(other);
      }
    }
  }
  if (Object.entries(s.positions).filter(([k]) => k.startsWith(color + '_')).every(([, p]) => p === 56)) {
    s.phase = 'OVER'; s.winner = color; s.pending = 0; s.options = [];
    event.matchOver = true; return {state: s, event};
  }
  complete(s, value, event.captured.length > 0);
  return {state: s, event};
}
export function rollState(input, value) {
  if (!Number.isInteger(value) || value < 1 || value > 6) reject('INVALID_DIE');
  const s = structuredClone(input);
  if (s.phase !== 'READY') reject('ROLL_NOT_READY');
  s.rollCount++; s.lastRoll = value; s.pending = value;
  const event = {kind: 'roll', color: s.current, value};
  if (value === 6) {
    if (s.sixes === 0) s.snapshot = {...s.positions};
    s.sixes++;
  } else s.sixes = 0;
  // Preserves the existing service's triple-six reset variant. Not a universal Ludo rule.
  if (s.sixes >= 3) {
    s.positions = {...s.snapshot}; s.pending = 0; s.options = []; s.sixes = 0;
    s.lastRoll = 0; s.openingLeft = 1; s.phase = 'READY';
    s.snapshot = {...s.positions}; event.kind = 'triple_reset';
    return {state: s, event};
  }
  s.options = Object.keys(s.positions).filter(k => k.startsWith(s.current + '_') &&
    (s.positions[k] === -1 ? value === 6 : s.positions[k] < 56 && s.positions[k] + value <= 56));
  if (!s.options.length) { event.kind = 'no_move'; complete(s, value); return {state: s, event}; }
  s.phase = 'CHOOSE';
  if (s.options.length === 1) {
    const r = moveState(s, s.options[0]); r.event.rollValue = value; return r;
  }
  event.choices = [...s.options]; return {state: s, event};
}
export function die() {
  const byte = new Uint8Array(1);
  do crypto.getRandomValues(byte); while (byte[0] >= 252);
  return 1 + byte[0] % 6;
}
const enc = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
function un64(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) reject('INVALID_TOKEN');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded + '='.repeat((4 - padded.length % 4) % 4)), c => c.charCodeAt(0));
}
async function keyFor(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);
}
export async function signSeat(secret, claims) {
  const payload = b64(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign('HMAC', await keyFor(secret), enc.encode(payload));
  return payload + '.' + b64(new Uint8Array(sig));
}
export async function verifySeat(secret, token, roomId) {
  try {
    if (typeof token !== 'string' || token.length > 1600) return null;
    const parts = token.split('.'); if (parts.length !== 2) return null;
    const valid = await crypto.subtle.verify('HMAC', await keyFor(secret), un64(parts[1]), enc.encode(parts[0]));
    if (!valid) return null;
    const claims = JSON.parse(new TextDecoder().decode(un64(parts[0])));
    if (claims.roomId !== roomId || !COLORS.includes(claims.color) ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() || claims.aud !== 'redhub-ludo-private-v1') return null;
    return claims;
  } catch { return null; }
}
async function secretEqual(a, b) {
  const [ha, hb] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const x = new Uint8Array(ha), y = new Uint8Array(hb); let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
const bearer = req => (req.headers.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9_.-]+)$/)?.[1];
async function body(req) {
  if (!(req.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) reject('CONTENT_TYPE');
  const reader = req.body?.getReader(); if (!reader) reject('INVALID_BODY');
  const chunks = []; let size = 0;
  while (true) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.length;
    if (size > 2048) { await reader.cancel(); reject('BODY_LIMIT'); }
    chunks.push(part.value);
  }
  const buffer = new Uint8Array(size); let pos = 0;
  for (const chunk of chunks) { buffer.set(chunk, pos); pos += chunk.length; }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer)); } catch { reject('INVALID_BODY'); }
  if (!value || Array.isArray(value) || typeof value !== 'object') reject('INVALID_BODY');
  return value;
}
const roomStub = (env, id) => env.MY_DURABLE_OBJECT.get(env.MY_DURABLE_OBJECT.idFromName(id));
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') return new Response(TEST_HTML, {
      headers: {...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"}
    });
    const configured = typeof env.ADMIN_KEY === 'string' && env.ADMIN_KEY.length >= 32 && !!env.MY_DURABLE_OBJECT;
    if (req.method === 'GET' && url.pathname === '/health') return json({ok: true, service: 'redhub-ludo-private-test', configured,
      warning: 'Not connected to Roblox or the existing RED HUB loader', revision: 1});
    if (!configured) return fail('SET_ADMIN_KEY_AND_MY_DURABLE_OBJECT_BINDING', 503);
    if (req.method !== 'POST') return fail('METHOD_NOT_ALLOWED', 405);
    // Browser calls are same-origin only; non-browser clients use seat credentials.
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin) return fail('ORIGIN_REJECTED', 403);
    try {
      if (url.pathname === '/api/admin/rooms') {
        const supplied = req.headers.get('X-Admin-Key') || '';
        if (supplied.length > 512 || !await secretEqual(supplied, env.ADMIN_KEY)) return fail('ADMIN_REQUIRED', 401);
        const id = crypto.randomUUID();
        const initialized = await roomStub(env, id).fetch(new Request('https://room.internal/init', {method: 'POST'}));
        if (!initialized.ok) return fail('ROOM_CREATE_FAILED', 503);
        const created = await initialized.json();
        const expiresAt = created.expiresAt;
        const seats = {};
        for (const color of COLORS) seats[color] = await signSeat(env.ADMIN_KEY, {
          aud: 'redhub-ludo-private-v1', roomId: id, color, exp: expiresAt, nonce: crypto.randomUUID()
        });
        return json({ok: true, roomId: id, expiresAt, seats});
      }
      const route = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(poll|roll|move|resign)$/);
      if (!route || !uuid(route[1])) return fail('NOT_FOUND', 404);
      const claims = await verifySeat(env.ADMIN_KEY, bearer(req), route[1]);
      if (!claims) return fail('INVALID_OR_EXPIRED_SEAT', 401);
      const payload = await body(req);
      return await roomStub(env, route[1]).fetch(new Request('https://room.internal/action', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: route[2], color: claims.color, payload})
      }));
    } catch (e) {
      const reason = e instanceof Error ? e.message : '';
      if (['BODY_LIMIT', 'CONTENT_TYPE', 'INVALID_BODY'].includes(reason)) return fail(reason, reason === 'BODY_LIMIT' ? 413 : 400);
      // Never log credentials or raw player input.
      console.error('LUDO_PRIVATE_REQUEST_FAILED');
      return fail('SERVICE_UNAVAILABLE', 503);
    }
  }
};
export class MyDurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.rates = new Map(); }
  async fetch(req) {
    // Serialize storage read -> validate -> write, including concurrent different players.
    return this.ctx.blockConcurrencyWhile(async () => {
      const path = new URL(req.url).pathname;
      if (path === '/init') {
        if (await this.ctx.storage.get('room')) return fail('ALREADY_INITIALIZED', 409);
        const room = {state: initialState(), revision: 0, lastEvent: null,
          createdAt: Date.now(), expiresAt: Date.now() + ROOM_TTL, recent: []};
        await this.ctx.storage.put('room', room);
        await this.ctx.storage.setAlarm(room.expiresAt);
        return json({ok: true, expiresAt: room.expiresAt});
      }
      if (path !== '/action') return fail('NOT_FOUND', 404);
      const {action, color, payload: p} = await req.json();
      if (!COLORS.includes(color) || !['poll', 'roll', 'move', 'resign'].includes(action) || !p || typeof p !== 'object') return fail('INVALID_ACTION');
      const room = await this.ctx.storage.get('room');
      if (!room || room.expiresAt <= Date.now()) return fail('ROOM_EXPIRED', 410);
      // Bounded replay cache: only identical action/payload for the same seat may replay.
      if (action !== 'poll' && !uuid(p.requestId)) return fail('REQUEST_ID_REQUIRED');
      const fingerprint = JSON.stringify([color, action, p.revision, p.tokenId ?? null]);
      if (action !== 'poll') {
        const prior = room.recent.find(x => x.requestId === p.requestId && x.color === color);
        if (prior) return prior.fingerprint === fingerprint ? json(prior.reply) : fail('REQUEST_ID_REUSED', 409);
      }
      const rateKey = color + ':' + (action === 'poll' ? 'poll' : 'mutation');
      const previous = this.rates.get(rateKey);
      const rate = !previous || Date.now() - previous.start >= 60000 ? {start: Date.now(), count: 0} : previous;
      rate.count++; this.rates.set(rateKey, rate);
      if (rate.count > (action === 'poll' ? 30 : 30)) return json({ok: false, reason: 'RATE_LIMIT'}, 429, {'Retry-After': '5'});
      const view = () => ({ok: true, color, revision: room.revision, state: room.state,
        event: room.lastEvent, expiresAt: room.expiresAt, pollMinSeconds: 2});
      if (action === 'poll') return json(view());
      if (!Number.isInteger(p.revision) || p.revision !== room.revision) return json({ok: false, reason: 'VERSION_CONFLICT', revision: room.revision}, 409);
      if (room.state.phase === 'OVER') return fail('MATCH_OVER', 409);
      if (action !== 'resign' && room.state.current !== color) return fail('NOT_YOUR_TURN', 409);
      let result;
      try {
        if (action === 'resign') {
          const state = structuredClone(room.state);
          state.phase = 'OVER'; state.winner = color === 'RED' ? 'YELLOW' : 'RED'; state.pending = 0; state.options = [];
          result = {state, event: {kind: 'resign', color, winner: state.winner}};
        } else result = action === 'roll' ? rollState(room.state, die()) : moveState(room.state, p.tokenId);
      } catch (e) { return fail(e.message === 'ILLEGAL_TOKEN' ? 'ILLEGAL_TOKEN' : 'ROLL_NOT_READY', 409); }
      room.state = result.state; room.lastEvent = result.event; room.revision++;
      const reply = view();
      room.recent.push({requestId: p.requestId, color, fingerprint, reply});
      // Keep data small. Older retries are rejected by revision after eviction, not re-applied.
      if (room.recent.length > 12) room.recent.splice(0, room.recent.length - 12);
      await this.ctx.storage.put('room', room);
      return json(reply);
    });
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}
const TEST_HTML = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RED HUB · Private Ludo Backend Test</title>
<style>
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#0c1120;color:#e9efff}body{max-width:900px;margin:auto;padding:24px}h1{font-size:26px}p{line-height:1.6;color:#b9c4dc}.badge{color:#ffcb79;font-weight:bold}.card{background:#151e33;border:1px solid #2d3954;border-radius:14px;padding:20px;margin:18px 0}label{display:block;margin:12px 0 6px}input,textarea,button{box-sizing:border-box;font:inherit;border-radius:8px;padding:11px;border:1px solid #455575}input,textarea{width:100%;background:#0c1427;color:white}button{background:#75e0cb;color:#081c23;font-weight:700;cursor:pointer;margin:7px 7px 7px 0}button:disabled{opacity:.4;cursor:default}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;color:#afc6ee}#status{min-height:24px;color:#ffcb79}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px;border-bottom:1px solid #30415f}a{color:#8fe4ff;overflow-wrap:anywhere}.muted{font-size:13px}#links{display:none}
</style>
<h1>RED HUB / Ludo backend lab</h1><div class="badge">PRIVATE TEST ONLY · NOT YOUR LIVE ROBLOX SCRIPT</div>
<p>Two-seat room test. No matchmaking, Roblox identity, disconnect penalty, leaderboard or chat. Manual sync keeps request usage low. Test rooms expire after 24 hours.</p>
<div class="card"><h2>1 / Owner creates a test room</h2>
<label for="admin">ADMIN_KEY (owner only)</label><input type="password" id="admin" autocomplete="off" placeholder="Cloudflare secret you configured">
<button id="create">Create private room</button><p class="muted">The key is used only for this same-origin request and is cleared immediately. Never give the owner key to players.</p>
<div id="links"><p>These links are private seat credentials. Anyone with a seat link can play that seat. Send only YELLOW to your trusted tester.</p><div id="seatLinks"></div><button id="useRed">Use RED here</button></div></div>
<div class="card"><h2>2 / Connect a seat</h2><label for="room">Room ID</label><input id="room" autocomplete="off"><label for="token">Seat token</label><textarea id="token" rows="2" autocomplete="off"></textarea>
<button id="connect">Connect / manual sync</button><button id="clear">Clear seat</button><p class="muted">Seat links fill these fields automatically. Credentials stay only in this page memory; no localStorage. URL fragment is cleared on load.</p></div>
<div class="card"><h2>3 / Test authoritative moves</h2><div id="summary">Not connected</div><p id="status" role="status"></p><button id="sync">Sync</button><button id="roll" disabled>Roll dice</button><button id="resign" disabled>Resign</button><div id="moves"></div>
<table><thead><tr><th>Token</th><th>Position</th></tr></thead><tbody id="positions"></tbody></table><p class="muted">-1 = home · 0–50 = shared track · 51–55 = home lane · 56 = finished. This is an API tester, not a rendered Ludo board.</p><pre id="event"></pre></div>
<script>
let snapshot=null,activeRoom='',activeToken='',busy=false,issued=null,nextSync=0;
const el=id=>document.getElementById(id), say=text=>{el('status').textContent=text};
try{const f=new URLSearchParams(location.hash.slice(1));if(f.get('room'))el('room').value=f.get('room');if(f.get('token'))el('token').value=f.get('token');if(location.hash)history.replaceState(null,'',location.pathname)}catch{}
async function request(path,payload,extra){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify(payload)});let data;try{data=await r.json()}catch{throw Error('HTTP_'+r.status+'_NON_JSON')}if(!r.ok||!data.ok)throw Error(data.reason||('HTTP_'+r.status));return data}
function render(){
 const s=snapshot&&snapshot.state;el('roll').disabled=busy||!s||s.phase!=='READY'||s.current!==snapshot.color;
 el('resign').disabled=busy||!s||s.phase==='OVER';el('moves').replaceChildren();el('positions').replaceChildren();
 if(!s){el('summary').textContent='Not connected';el('event').textContent='';return}
 el('summary').textContent='You: '+snapshot.color+' | Turn: '+s.current+' | '+s.phase+' | Revision '+snapshot.revision+(s.winner?' | Winner: '+s.winner:'');
 for(const [key,value] of Object.entries(s.positions)){const tr=document.createElement('tr');for(const text of [key,String(value)]){const td=document.createElement('td');td.textContent=text;tr.append(td)}el('positions').append(tr)}
 if(s.phase==='CHOOSE'&&s.current===snapshot.color)for(const token of s.options){const b=document.createElement('button');b.textContent='Move '+token;b.disabled=busy;b.onclick=()=>action('move',token);el('moves').append(b)}
 el('event').textContent=JSON.stringify(snapshot.event,null,2);
}
async function sync(){if(busy)return;if(Date.now()<nextSync){say('Please wait two seconds between syncs.');return}activeRoom=el('room').value.trim();activeToken=el('token').value.trim();if(!activeRoom||!activeToken){say('Room ID and seat token required.');return}busy=true;render();try{snapshot=await request('/api/rooms/'+encodeURIComponent(activeRoom)+'/poll',{}, {Authorization:'Bearer '+activeToken});say('Synced. No automatic polling.')}catch(e){snapshot=null;say(e.message)}finally{nextSync=Date.now()+2000;busy=false;render()}}
async function action(name,tokenId){if(busy||!snapshot)return;busy=true;render();try{snapshot=await request('/api/rooms/'+encodeURIComponent(activeRoom)+'/'+name,{requestId:crypto.randomUUID(),revision:snapshot.revision,...(tokenId?{tokenId}:{})},{Authorization:'Bearer '+activeToken});say('Action saved. Other player: press Sync.')}catch(e){say(e.message+' — press Sync before retrying.')}finally{busy=false;render()}}
el('create').onclick=async()=>{if(busy)return;const secret=el('admin').value;el('admin').value='';busy=true;el('create').disabled=true;try{issued=await request('/api/admin/rooms',{}, {'X-Admin-Key':secret});el('seatLinks').replaceChildren();for(const color of ['RED','YELLOW']){const p=document.createElement('p'),a=document.createElement('a');a.textContent='Open '+color+' seat';a.href=location.origin+'/#'+new URLSearchParams({room:issued.roomId,token:issued.seats[color]});a.target='_blank';a.rel='noopener noreferrer';p.append(a);el('seatLinks').append(p)}el('links').style.display='block';say('Room created. Keep the links private.')}catch(e){say(e.message)}finally{busy=false;el('create').disabled=false}};
el('useRed').onclick=()=>{if(!issued)return;el('room').value=issued.roomId;el('token').value=issued.seats.RED;sync()};
el('connect').onclick=sync;el('sync').onclick=sync;el('roll').onclick=()=>action('roll');el('resign').onclick=()=>{if(confirm('Resign this TEST match?'))action('resign')};el('clear').onclick=()=>{if(busy)return;activeRoom='';activeToken='';snapshot=null;el('room').value='';el('token').value='';render();say('Seat cleared.')};
</script></html>`;
