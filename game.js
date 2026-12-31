import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getDatabase, ref, set, get, update, remove, onValue, runTransaction } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyDlowcVhSKxpV-FM1hBaYyRiotQRo7LwKU",
  authDomain: "shootout-arena.firebaseapp.com",
  databaseURL: "https://shootout-arena-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "shootout-arena",
  storageBucket: "shootout-arena.firebasestorage.app",
  messagingSenderId: "386813633537",
  appId: "1:386813633537:web:b07542f1def0df4c7e4c00",
  measurementId: "G-8DPMMVLTEC"
};

const $ = id => document.getElementById(id);
const COLORS = ["#ff5f6d", "#4da3ff", "#ff9c54", "#55e0d0"];
const TEAM = ["RED", "BLUE"], GOAL = 10;
// speed px per 16ms, delay ms between shots, pellets, spread radians, bullet life ms
const SPOTS = [[70,672],[1210,672],[160,322],[1120,322]];
const TEAMS = [["BLUE","#3fb8ff"],["ORANGE","#ff8a3d"]];
// Stones: pass through from below and sides, land on top, block bullets and blasts. Last one is the ground.
const LEDGES = [[140,560,220,26],[920,560,220,26],[510,470,260,28],[60,340,200,26],[1020,340,200,26],[340,240,180,24],[760,240,180,24],[550,130,180,24],[0,690,1280,30]];
const WALLS = [[420,560,32,130],[828,560,32,130],[624,280,32,190],[300,440,28,120],[952,440,28,120]]; // solid from every side
const STONES = [...LEDGES, ...WALLS];
const MAG = [30, 40, 6, 5], RELOAD = [1500, 1800, 2200, 2500];
// name, delay ms, damage, pellets, spread, speed
const GUNS = [["RIFLE",170,18,1,.04,11],["SMG",90,9,1,.12,10],["SHOTGUN",750,13,6,.3,9],["SNIPER",1200,75,1,0,19]];
const inStone = (x, y) => STONES.some(([a, b, w, h]) => x >= a && x <= a + w && y >= b && y <= b + h);
const clear = (x, y, u, v) => { for (let i = 1; i < 20; i++) if (inStone(x + (u - x) * i / 20, y + (v - y) * i / 20)) return false; return true; };
let body = null, gun = 0, lastFrame = 0;
const WORLD = { w: 1280, h: 720 };
const MAX_PLAYERS = 4, TIMEOUT = 90000;
let auth, db, uid = null, roomCode = null, roomData = null, isHost = false;
let unsubscribeRoom = null, frameId = null, heartbeat = null;
let lastWrite = 0, lastTick = 0, lastShot = 0, busy = false, online = false, clockOffset = 0;
let keys = {}, pointer = { x: 480, y: 300, down: false }, touch = null;
const canvas = $("arena"), ctx = canvas.getContext("2d");

// All timestamps use Firebase server time, so a wrong device clock cannot evict players.
const serverNow = () => Date.now() + clockOffset;
const isStale = p => !p || !(serverNow() - p.lastSeen <= TIMEOUT);
const roomPath = (code = roomCode) => ref(db, "rooms/" + code);
const playerPath = () => ref(db, "rooms/" + roomCode + "/players/" + uid);
const playerEntries = (data = roomData) => Object.entries(data?.players || {}).filter(([id, p]) => p && p.uid === id);
const me = () => roomData?.players?.[uid];
const message = (id, text) => { $(id).textContent = text || ""; };
const cleanName = v => v.trim().replace(/[<>]/g, "").slice(0, 16) || "Player";
const fresh = i => ({ x: SPOTS[i % 4][0], y: SPOTS[i % 4][1], team: i % 2, color: TEAMS[i % 2][1], hp: 100, score: 0, deaths: 0, alive: true, aim: 0, gun: 0 });
const newPlayer = (i) => ({ uid, name: cleanName($("playerName").value), color: COLORS[i % 4], ...fresh(i), lastSeen: serverNow() });

function showScreen(id) {
  ["homeScreen", "lobbyScreen", "gameScreen"].forEach(n => $(n).classList.toggle("hidden", n !== id));
}
function readableError(e) {
  const t = (String(e?.code || "") + " " + String(e?.message || e)).toLowerCase();
  if (t.includes("permission")) return "Firebase denied this action. Check Database rules and Anonymous sign-in.";
  if (t.includes("unauthorized-domain")) return "Add mayuresh1102.github.io to Firebase Authorized domains.";
  if (t.includes("operation-not-allowed")) return "Enable Anonymous sign-in in Firebase Authentication.";
  if (t.includes("network")) return "Network problem. Check your connection and retry.";
  return e?.message || "Something went wrong.";
}
async function ensureAuth() {
  uid = auth.currentUser?.uid || (await signInAnonymously(auth)).user.uid;
}

async function createRoom() {
  message("homeMessage");
  $("createBtn").disabled = true;
  try {
    await ensureAuth();
    for (let i = 0; i < 10; i++) {
      const code = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "X");
      const tx = await runTransaction(roomPath(code), current => {
        if (current) return;
        return { code, host: uid, status: "lobby", createdAt: serverNow(), players: { [uid]: newPlayer(0) } };
      }, { applyLocally: false });
      if (tx.committed) return enterRoom(code);
    }
    throw new Error("Could not create a room. Try again.");
  } catch (e) { message("homeMessage", readableError(e)); }
  finally { $("createBtn").disabled = false; }
}

async function joinRoom() {
  message("homeMessage");
  const code = $("roomCodeInput").value.trim().toUpperCase();
  if (code.length !== 6) return message("homeMessage", "Enter the 6-character room code.");
  $("joinBtn").disabled = true;
  try {
    await ensureAuth();
    if (!(await get(roomPath(code))).exists()) throw new Error("Room not found. Check the code.");
    let reason = "";
    const tx = await runTransaction(roomPath(code), room => {
      // First pass may see an empty local cache. Returning null (not undefined)
      // makes Firebase retry with the real server data instead of giving up.
      if (room === null) return null;
      reason = "";
      if (room.status !== "lobby") { reason = "This match has already started."; return; }
      const players = room.players || {};
      for (const id in players) if (players[id]?.uid !== id || isStale(players[id])) delete players[id];
      const count = Object.keys(players).length;
      if (!players[uid] && count >= MAX_PLAYERS) { reason = "This room is full (4 players)."; return; }
      const used = Object.values(players).map(p => p.color);
      const slot = COLORS.findIndex(c => !used.includes(c));
      players[uid] = players[uid] ? { ...players[uid], lastSeen: serverNow() } : newPlayer(Math.max(slot, 0));
      if (!players[room.host]) room.host = uid;
      room.players = players;
      return room;
    }, { applyLocally: false });
    if (!tx.committed || !tx.snapshot.val()?.players?.[uid]) throw new Error(reason || "Could not join. Please try again.");
    enterRoom(code);
  } catch (e) { message("homeMessage", readableError(e)); }
  finally { $("joinBtn").disabled = false; }
}

function beat() {
  if (roomCode && me()) update(playerPath(), { lastSeen: serverNow() }).catch(console.warn);
}
function enterRoom(code) {
  roomCode = code;
  showScreen("lobbyScreen");
  unsubscribeRoom = onValue(roomPath(), onRoom, e => message("lobbyMessage", readableError(e)));
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { beat(); tidy(); }, 15000);
  beat();
}
function exitRoom(text) {
  unsubscribeRoom?.(); unsubscribeRoom = null;
  clearInterval(heartbeat); stopLoop();
  roomCode = roomData = null; isHost = false; busy = false;
  showScreen("homeScreen"); message("homeMessage", text);
}
// Replace a silent host, and let the host clear silent players from the lobby.
function tidy() {
  if (!roomData?.players || !me()) return;
  if (isStale(roomData.players[roomData.host])) {
    const next = playerEntries().filter(([, p]) => !isStale(p)).map(([id]) => id).sort()[0];
    if (next === uid) update(roomPath(), { host: uid }).catch(console.warn);
  } else if (isHost && roomData.status === "lobby") {
    for (const [id, p] of playerEntries()) if (isStale(p)) remove(ref(db, "rooms/" + roomCode + "/players/" + id)).catch(console.warn);
  }
}
function onRoom(snapshot) {
  if (!snapshot.exists()) return exitRoom("The room was closed.");
  roomData = snapshot.val();
  isHost = roomData.host === uid;
  $("copyCodeBtn").textContent = roomCode + " ⧉";
  $("gameRoomCode").textContent = roomCode;
  renderLobby(); renderScoreboard();
  if (roomData.status === "lobby") {
    stopLoop(); $("gameOverlay").classList.add("hidden"); showScreen("lobbyScreen");
    if (!me()) message("lobbyMessage", "You were disconnected. Leave and rejoin with code " + roomCode + ".");
  } else {
    showScreen("gameScreen");
    if (roomData.status === "playing") { $("gameOverlay").classList.add("hidden"); startLoop(); }
    else showWinner(roomData.winner);
  }
}
function renderLobby() {
  const entries = playerEntries();
  $("playerCount").textContent = entries.length + " / 4";
  $("lobbyPlayers").innerHTML = "";
  for (const [id, p] of entries) {
    const make = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; };
    const row = make("div", "player-row", ""), info = make("div", "player-info", "");
    const avatar = make("div", "avatar", p.name.slice(0, 1).toUpperCase());
    avatar.style.background = p.color;
    info.append(make("strong", "", p.name), make("small", "", TEAMS[playerEntries().findIndex(e => e[0] === id) % 2][0] + " TEAM" + (id === uid ? " · You" : "")));
    row.append(avatar, info, make("span", "host-tag", id === roomData.host ? "HOST" : ""));
    $("lobbyPlayers").append(row);
  }
  $("startBtn").classList.toggle("hidden", !isHost);
  $("startBtn").disabled = entries.length < 2;
  message("lobbyMessage", !isHost ? "Waiting for the host to start the match…" : entries.length < 2 ? "Waiting for at least one more player…" : "Your crew is ready. Start the match!");
}
function renderScoreboard() {
  $("scoreboardPlayers").innerHTML = "";
  for (const [id, p] of playerEntries().sort((a, b) => b[1].score - a[1].score)) {
    const make = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; };
    const row = make("div", "score-row", ""), track = make("div", "hp-track", ""), fill = make("div", "hp-fill", "");
    fill.style.width = p.hp + "%"; fill.style.background = p.color;
    track.append(fill);
    row.append(make("strong", "", p.name + (id === uid ? " (YOU)" : "")), make("span", "", TEAMS[p.team][0] + " · " + p.score + " KILLS"), track);
    $("scoreboardPlayers").append(row);
  }
}
async function startMatch() {
  const entries = playerEntries();
  if (!isHost || entries.length < 2) return;
  const changes = { status: "playing", bullets: null, winner: null, startedAt: serverNow() };
  entries.forEach(([id], i) => {
    for (const [k, v] of Object.entries(fresh(i))) changes["players/" + id + "/" + k] = v;
  });
  try { await update(roomPath(), changes); }
  catch (e) { message("lobbyMessage", readableError(e)); }
}
async function backToLobby() {
  if (!isHost) return message("gameMessage", "Only the host can return to the lobby.");
  try { await update(roomPath(), { status: "lobby", bullets: null, winner: null }); }
  catch (e) { message("gameMessage", readableError(e)); }
}
async function leaveRoom() {
  const path = isHost ? roomPath() : playerPath();
  exitRoom();
  try { await remove(path); } catch (e) { message("homeMessage", readableError(e)); }
}
function showWinner(winner) {
  stopLoop();
  $("winnerText").textContent = winner === "draw" ? "DRAW!" : winner + " TEAM WINS!";
  $("winnerSubtext").textContent = winner === TEAMS[me()?.team]?.[0] ? "Your squad takes it." : "Rematch soon?";
  $("gameOverlay").classList.remove("hidden");
}
function startLoop() { if (!frameId) frameId = requestAnimationFrame(loop); }
function stopLoop() { if (frameId) cancelAnimationFrame(frameId); frameId = null; }
function loop(now) {
  frameId = requestAnimationFrame(loop);
  if (roomData?.status !== "playing") return;
  movePlayer(now);
  if (isHost && now - lastTick > 55) { const dt = Math.min(now - lastTick, 100); lastTick = now; simulate(dt); }
  draw();
}
function movePlayer(now) {
  const p = me(), dt = Math.min(now - lastFrame, 50) / 1000;
  lastFrame = now;
  if (!p?.alive) { body = null; return; }
  const id = roomData.startedAt + ":" + p.deaths;
  if (body?.id !== id) body = { id, x: p.x, y: p.y, vy: 0, fuel: 1, g: 3, m: 2, ammo: [...MAG], reload: 0, rg: 0 };
  const dx = Math.max(-1, Math.min(1, (keys.d || keys.ArrowRight ? 1 : 0) - (keys.a || keys.ArrowLeft ? 1 : 0) + (touch?.dx || 0)));
  const up = keys.w || keys.ArrowUp || keys[" "] || touch?.dy < -.4;
  const down = keys.s || keys.ArrowDown || touch?.dy > .6;
  const feet = body.y + 18;
  body.vy = Math.min(600, body.vy + (up && body.fuel > 0 ? -900 : 900) * dt);
  if (up) body.vy = Math.max(body.vy, -300);
  body.fuel = Math.max(0, Math.min(1, body.fuel + (up ? -.45 : .35) * dt));
  body.x = Math.max(16, Math.min(WORLD.w - 16, body.x + dx * 230 * dt));
  const overlaps = ([a, b, w, h]) => body.x + 12 > a && body.x - 12 < a + w && body.y + 18 > b && body.y - 18 < b + h;
  for (const r of WALLS) if (overlaps(r)) body.x = body.x < r[0] + r[2] / 2 ? r[0] - 12 : r[0] + r[2] + 12;
  body.y = Math.max(20, body.y + body.vy * dt);
  for (const r of WALLS) if (overlaps(r)) {
    body.y = body.vy < 0 ? r[1] + r[3] + 18 : r[1] - 18; body.vy = 0;
  }
  // one-way landing: only when the feet cross a stone's top while falling
  for (const [a, b, w, h] of LEDGES) {
    if (body.vy >= 0 && (!down || b === 690) && body.x > a - 10 && body.x < a + w + 10 && feet <= b + 1 && body.y + 18 >= b) { body.y = b - 18; body.vy = 0; }
  }
  if (touch) { // touch: auto-aim at the nearest enemy
    const foe = playerEntries().map(e => e[1]).filter(q => q.alive && q.team !== p.team).sort((a, b) => Math.hypot(a.x - body.x, a.y - body.y) - Math.hypot(b.x - body.x, b.y - body.y))[0];
    if (foe) pointer = { x: foe.x, y: foe.y, down: pointer.down };
  }
  const aim = Math.atan2(pointer.y - body.y, pointer.x - body.x);
  if (body.reload > 0 && body.rg !== gun) body.reload = 0; // switching guns cancels
  if (body.reload > 0 && (body.reload -= dt * 1000) <= 0) body.ammo[gun] = MAG[gun];
  if (!body.ammo[gun]) reload();
  if (pointer.down && body.reload <= 0 && body.ammo[gun] > 0 && now - lastShot > GUNS[gun][1]) { body.ammo[gun]--; shoot(aim, now); }
  if (now - lastWrite > 50) {
    lastWrite = now;
    update(playerPath(), { x: body.x, y: body.y, aim, gun }).catch(console.warn);
  }
}
function spawn(data) {
  const id = uid + "_" + Math.random().toString(36).slice(2, 9);
  set(ref(db, "rooms/" + roomCode + "/bullets/" + id), { owner: uid, createdAt: serverNow(), ...data }).catch(console.warn);
}
function shoot(aim, now) {
  lastShot = now;
  const [, , dmg, pellets, spread, speed] = GUNS[gun];
  for (let i = 0; i < pellets; i++) {
    const a = aim + (Math.random() - .5) * spread;
    // starts at the body, so a muzzle poking past a stone cannot shoot through it
    spawn({ x: body.x, y: body.y, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, dmg });
  }
}
function reload() {
  if (!body || body.reload > 0 || body.ammo[gun] === MAG[gun]) return;
  body.reload = RELOAD[gun]; body.rg = gun;
}
function throwBomb(k) { // "g" grenade, "m" molotov
  if (roomData?.status !== "playing" || !body || !me()?.alive || body[k] <= 0) return;
  body[k]--;
  const a = Math.atan2(pointer.y - body.y, pointer.x - body.x);
  spawn({ k, x: body.x, y: body.y, vx: Math.cos(a) * 8, vy: Math.sin(a) * 8 });
}
// Host-only. Uses update() on changed fields: a whole-room transaction gets
// cancelled whenever the host also writes its own movement or bullets.
async function simulate(dt) {
  if (busy) return;
  busy = true;
  const players = structuredClone(roomData.players || {}), changes = {}, now = serverNow();
  const hurt = (pid, dmg, owner) => {
    const p = players[pid], by = players[owner];
    if (!p.alive || (by && pid !== owner && by.team === p.team)) return; // no friendly fire
    p.hp = Math.max(0, p.hp - dmg); p.alive = p.hp > 0;
    const at = "players/" + pid + "/";
    changes[at + "hp"] = p.hp; changes[at + "alive"] = p.alive;
    if (p.alive) return;
    changes[at + "deaths"] = p.deaths + 1; changes[at + "respawnAt"] = now + 3000;
    if (by && pid !== owner) changes["players/" + owner + "/score"] = ++by.score;
  };
  const near = (x, y, r) => Object.entries(players).filter(([, p]) => Math.hypot(p.x - x, p.y - y) < r && clear(x, y, p.x, p.y));
  for (const [id, b] of Object.entries(roomData.bullets || {})) {
    const at = "bullets/" + id, age = now - b.createdAt;
    if (b.k === "boom") { if (age > 300) changes[at] = null; continue; }
    if (b.k === "fire") {
      if (age > 5000) changes[at] = null;
      else if (now - b.tick > 500) { changes[at + "/tick"] = now; for (const [pid] of near(b.x, b.y - 10, 65)) hurt(pid, 12, b.owner); }
      continue;
    }
    let { x, y, vx, vy } = b, gone = age > 2500, broke = false;
    const f = dt / 16, steps = Math.ceil(dt / 8);
    for (let s = 0; s < steps && !gone && !broke; s++) {
      if (b.k) vy += .3 * f / steps;
      const nx = x + vx * f / steps, ny = y + vy * f / steps;
      if (nx < 0 || nx > WORLD.w) { if (b.k) vx = -vx; else gone = true; continue; }
      if (inStone(nx, ny)) {
        if (b.k === "m") broke = true;
        else if (b.k === "g") { if (inStone(nx, y)) vx *= -.6; else { vy *= -.5; vx *= .7; } }
        else gone = true;
        continue;
      }
      x = nx; y = ny;
      if (b.k) continue;
      const hit = Object.entries(players).find(([pid, p]) => pid !== b.owner && p.alive && p.team !== players[b.owner]?.team && Math.hypot(p.x - x, p.y - y) < 20);
      if (hit) { hurt(hit[0], b.dmg, b.owner); gone = true; }
    }
    if (b.k === "g" && age > 2000) {
      for (const [pid] of near(x, y, 110)) hurt(pid, 70, b.owner);
      changes[at] = { k: "boom", owner: b.owner, x, y, createdAt: now };
    } else if (broke) changes[at] = { k: "fire", owner: b.owner, x, y, createdAt: now, tick: 0 };
    else if (gone) changes[at] = null;
    else Object.assign(changes, { [at + "/x"]: x, [at + "/y"]: y, [at + "/vx"]: vx, [at + "/vy"]: vy });
  }
  const kills = [0, 0], count = [0, 0];
  Object.entries(players).forEach(([pid, p], i) => {
    if (p.uid !== pid) return;
    kills[p.team] += p.score;
    if (isStale(p)) return;
    count[p.team]++;
    if (!p.alive && p.respawnAt < now) {
      const [x, y] = SPOTS[(p.team + 2 * (p.deaths % 2)) % 4];
      Object.assign(changes, { ["players/" + pid + "/alive"]: true, ["players/" + pid + "/hp"]: 100, ["players/" + pid + "/x"]: x, ["players/" + pid + "/y"]: y });
    }
  });
  const over = kills[0] >= 10 || kills[1] >= 10 || now - roomData.startedAt > 180000 || !count[0] || !count[1];
  if (over) {
    changes.status = "finished";
    const w = !count[0] ? 1 : !count[1] ? 0 : kills[0] === kills[1] ? -1 : kills[0] > kills[1] ? 0 : 1;
    changes.winner = w < 0 ? "draw" : TEAMS[w][0];
  }
  try { if (Object.keys(changes).length) await update(roomPath(), changes); }
  catch (e) { message("gameMessage", readableError(e)); }
  finally { busy = false; }
}
function poly(color, ...pts) {
  ctx.fillStyle = color; ctx.beginPath();
  for (let i = 0; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath(); ctx.fill();
}
function soldier(p, x, y, mine) {
  const t = performance.now() / 90, step = Math.abs(x - (p.lx ?? x)) > .1 || keys.a || keys.d ? Math.sin(t) * 6 : 0;
  const face = Math.cos(p.aim) < 0 ? -1 : 1;
  ctx.save(); ctx.translate(x, y);
  poly("#26303f", -7,6, -1,6, -3+step,18, -10+step,18);
  poly("#1a222e", 1,6, 7,6, 10-step,18, 3-step,18);
  poly(p.color, -11,-8, 9,-9, 8,8, -8,8);
  poly("#ffffff40", -11,-8, 9,-9, -8,8);
  poly("#e8b48c", -6,-20, 6,-21, 8,-12, 0,-8, -7,-12);
  poly(p.color, -9,-18, -4,-27, 6,-26, 10,-18);
  poly("#0b1422", face*2,-17, face*7,-17, face*6,-14, face*2,-14);
  ctx.rotate(p.aim); ctx.scale(1, face);
  const len = [22, 17, 20, 32][p.gun || 0];
  poly("#aab4c4", 2,-3, len,-3, len,1, 2,3);
  poly("#4a5568", 4,1, 10,1, 8,9, 4,9);
  ctx.restore();
  ctx.fillStyle = mine ? "#ffe18b" : "#fff"; ctx.font = "bold 11px system-ui"; ctx.textAlign = "center";
  ctx.fillText(p.name.slice(0, 9), x, y - 37);
  ctx.fillStyle = "#263247"; ctx.fillRect(x - 17, y - 34, 34, 4);
  ctx.fillStyle = p.color; ctx.fillRect(x - 17, y - 34, 34 * p.hp / 100, 4);
}
function draw() {
  poly("#152238", 0,0, WORLD.w,0, WORLD.w,WORLD.h, 0,WORLD.h);
  ctx.save(); ctx.scale(WORLD.w / 960, WORLD.h / 600);
  poly("#1c2d49", 0,600, 0,380, 170,240, 330,420, 520,210, 720,400, 850,280, 960,370, 960,600);
  poly("#243a5c", 0,600, 0,490, 240,370, 420,520, 650,390, 960,510, 960,600);
  ctx.restore();
  for (const [x, y, w, h] of LEDGES) {
    poly("#6b7280", x,y, x+w,y, x+w-8,y+h, x+8,y+h);
    poly("#4b5262", x+w*.4,y, x+w,y, x+w-8,y+h, x+w*.55,y+h);
    poly("#7ccf6b", x,y, x+w,y, x+w-4,y+6, x+4,y+6);
  }
  for (const [x, y, w, h] of WALLS) {
    poly("#8b7d6b", x,y, x+w,y, x+w,y+h, x,y+h);
    poly("#665a4c", x+w*.55,y, x+w,y, x+w,y+h, x+w*.55,y+h);
    for (let k = y + 24; k < y + h; k += 24) poly("#4a4136", x,k, x+w,k, x+w,k+3, x,k+3);
  }
  for (const b of Object.values(roomData.bullets || {})) {
    const { x, y } = b;
    if (b.k === "fire") for (let i = -3; i <= 3; i++) poly(i % 2 ? "#ffb02e" : "#ff5a2a", x+i*17-10,y, x+i*17,y-18-Math.random()*16, x+i*17+10,y);
    else if (b.k === "boom") poly("#ffd35acc", x-90,y, x-30,y-30, x,y-90, x+30,y-30, x+90,y, x+30,y+30, x,y+90, x-30,y+30);
    else if (b.k) poly(b.k === "g" ? "#6fbf4a" : "#ff7a2a", x-5,y, x,y-7, x+5,y, x,y+6);
    else poly("#ffe18b", x-3,y, x,y-3, x+3,y, x,y+3);
  }
  const score = [0, 0];
  for (const [id, p] of playerEntries()) {
    score[p.team] += p.score;
    const mine = id === uid;
    if (p.alive) soldier(p, mine && body ? body.x : p.x, mine && body ? body.y : p.y, mine);
  }
  const left = Math.max(0, Math.ceil(180 - (serverNow() - roomData.startedAt) / 1000));
  ctx.font = "bold 18px system-ui"; ctx.textAlign = "center"; ctx.fillStyle = "#fff";
  ctx.fillText("BLUE " + score[0] + "   " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + "   " + score[1] + " ORANGE", WORLD.w / 2, 26);
  ctx.textAlign = "left"; ctx.font = "bold 13px system-ui";
  if (body) {
    ctx.fillText(GUNS[gun][0] + "  " + (body.reload > 0 ? "RELOADING…" : body.ammo[gun] + "/" + MAG[gun] + " (R)") + "   Grenade " + body.g + "   Molly " + body.m, 12, 24);
    ctx.fillStyle = "#ffb02e"; ctx.fillRect(12, 32, 100 * body.fuel, 6);
  } else if (me() && !me().alive) ctx.fillText("Respawning…", 12, 24);
}
function point(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * WORLD.w / r.width, y: (e.clientY - r.top) * WORLD.h / r.height };
}
const keyName = e => e.key.length === 1 ? e.key.toLowerCase() : e.key;
window.addEventListener("keydown", e => {
  if (e.target?.tagName === "INPUT") return; // allow spaces in names
  if (e.key.startsWith("Arrow") || e.key === " ") e.preventDefault();
  keys[keyName(e)] = true;
  if (!e.repeat && keyName(e) === "r") reload();
  if (!e.repeat && "1234".includes(e.key)) gun = e.key - 1;
  if (!e.repeat && (keyName(e) === "g" || keyName(e) === "f")) throwBomb(keyName(e) === "g" ? "g" : "m");
});
window.addEventListener("keyup", e => { keys[keyName(e)] = false; });
window.addEventListener("blur", () => { keys = {}; });
canvas.addEventListener("pointerdown", e => {
  canvas.setPointerCapture(e.pointerId);
  const at = point(e);
  pointer = { ...at, down: true };
  if (e.pointerType === "touch") touch = { sx: e.clientX, sy: e.clientY, dx: 0, dy: 0 };
});
canvas.addEventListener("pointermove", e => {
  pointer = { ...point(e), down: pointer.down };
  if (touch) { touch.dx = Math.max(-1, Math.min(1, (e.clientX - touch.sx) / 70)); touch.dy = Math.max(-1, Math.min(1, (e.clientY - touch.sy) / 70)); }
});
const release = () => { pointer.down = false; touch = null; };
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", joinRoom);
$("startBtn").addEventListener("click", startMatch);
$("backLobbyBtn").addEventListener("click", backToLobby);
$("leaveLobbyBtn").addEventListener("click", leaveRoom);
$("leaveGameBtn").addEventListener("click", leaveRoom);
$("roomCodeInput").addEventListener("input", e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6); });
$("copyCodeBtn").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(roomCode); message("lobbyMessage", "Room code copied!"); }
  catch { message("lobbyMessage", "Room code: " + roomCode); }
});
$("playerName").value = localStorage.getItem("shootoutName") || "";
$("playerName").addEventListener("change", e => localStorage.setItem("shootoutName", cleanName(e.target.value)));

// bigger play area
canvas.width = WORLD.w; canvas.height = WORLD.h;
const style = document.createElement("style");
style.textContent = ".app-shell{width:calc(100% - 20px);max-width:1800px}#gameScreen{padding:12px 0}.game-layout{grid-template-columns:1fr}canvas{width:auto;max-width:100%;max-height:85vh;margin:auto}:fullscreen canvas{max-height:100vh}";
document.head?.append(style);
// on-screen buttons for phones, and updated help text
const bar = document.createElement("div");
for (const [label, act] of [["SWAP GUN", () => { gun = (gun + 1) % GUNS.length; }], ["RELOAD (R)", reload], ["FULL SCREEN", () => canvas.parentElement?.requestFullscreen?.()], ["GRENADE (G)", () => throwBomb("g")], ["MOLLY (F)", () => throwBomb("m")]]) {
  const b = document.createElement("button");
  b.className = "button secondary"; b.textContent = label; b.addEventListener("click", act); bar.append(b);
}
canvas.parentElement?.after(bar);
const help = document.querySelector?.(".controls");
if (help) help.textContent = "A/D move · W or Space jetpack · S drop down · Mouse aim and shoot · 1–4 guns · R reload · G grenade · F molly · First team to 10 kills wins.";
function status(ok, text) { $("connectionDot").style.background = ok ? "#55e0d0" : "#ff9c54"; $("connectionText").textContent = text; }
const showStatus = () => status(online && !!uid, online && uid ? "Connected to multiplayer" : "Connecting…");
try {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app); db = getDatabase(app);
  onValue(ref(db, ".info/connected"), s => { online = s.val() === true; showStatus(); if (online) beat(); });
  onValue(ref(db, ".info/serverTimeOffset"), s => { clockOffset = s.val() || 0; });
  onAuthStateChanged(auth, user => { uid = user?.uid || null; showStatus(); });
  signInAnonymously(auth).catch(e => status(false, readableError(e)));
} catch (e) { status(false, readableError(e)); }
