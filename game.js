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
const GUNS = [
  { name: "RIFLE", dmg: 18, delay: 180, speed: 12, n: 1, spread: .05, life: 1000, len: 24 },
  { name: "SHOTGUN", dmg: 14, delay: 750, speed: 11, n: 5, spread: .35, life: 350, len: 20 },
  { name: "SNIPER", dmg: 75, delay: 1200, speed: 22, n: 1, spread: 0, life: 900, len: 34 },
  { name: "SMG", dmg: 9, delay: 90, speed: 11, n: 1, spread: .16, life: 700, len: 16 }];
const LEDGES = [[0,570,960,30],[90,440,200,18],[670,440,200,18],[370,350,220,18],[60,230,180,18],[720,230,180,18],[400,150,160,18]];
const solid = (x, y) => LEDGES.some(([a, b, w, h]) => x > a && x < a + w && y > b && y < b + h);
let gun = 0, body = null; const anim = {};
const SPOTS = [[120,540],[840,540],[150,200],[810,200]];
const WORLD = { w: 960, h: 600 };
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
const fresh = i => ({ x: SPOTS[i % 4][0], y: SPOTS[i % 4][1], hp: 100, score: 0, alive: true, aim: 0, gun: 0, team: i % 2, respawnAt: 0, spawn: serverNow() });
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
    info.append(make("strong", "", p.name), make("small", "", id === uid ? "You" : "Ready to play"));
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
    row.append(make("strong", "", p.name + (id === uid ? " (YOU)" : "")), make("span", "", TEAM[p.team] + " · " + p.score + " KILLS"), track);
    $("scoreboardPlayers").append(row);
  }
}
async function startMatch() {
  const entries = playerEntries();
  if (!isHost || entries.length < 2) return;
  const changes = { status: "playing", bullets: null, winner: null, teamScore: [0, 0] };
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
function showWinner(team) {
  stopLoop(); draw();
  $("winnerText").textContent = team === me()?.team ? "VICTORY!" : (TEAM[team] || "NO") + " TEAM WINS";
  $("winnerSubtext").textContent = "RED " + (roomData.teamScore?.[0] || 0) + " : " + (roomData.teamScore?.[1] || 0) + " BLUE";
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
  const p = me();
  const dt = Math.min(now - (body?.t ?? now - 16), 50) / 16; 
  if (!p) return;
  if (!body || body.spawn !== p.spawn) { body = { x: p.x, y: p.y, vy: 0, spawn: p.spawn }; gun = 0; }
  body.t = now;
  if (!p.alive) return;
  const left = keys.a || keys.ArrowLeft || touch?.dx < -.3, right = keys.d || keys.ArrowRight || touch?.dx > .3;
  const jet = keys.w || keys.ArrowUp || keys[" "] || touch?.dy < -.4;
  body.x = Math.max(16, Math.min(WORLD.w - 16, body.x + ((right ? 1 : 0) - (left ? 1 : 0)) * 4 * dt));
  body.vy = Math.max(-5, Math.min(9, body.vy + (jet ? -.45 : .42) * dt));
  const ny = body.y + body.vy * dt;
  // land on a ledge only when falling onto it from above (feet are 20px below centre)
  const floor = LEDGES.find(([a, b, w]) => body.x > a && body.x < a + w && body.y + 20 <= b + 1 && ny + 20 >= b);
  if (body.vy >= 0 && floor) { body.y = floor[1] - 20; body.vy = 0; }
  else body.y = Math.max(24, ny);
  const aim = Math.atan2(pointer.y - body.y, pointer.x - body.x);
  if (pointer.down && now - lastShot > GUNS[gun].delay) shoot(aim, now);
  if (now - lastWrite > 50 && (Math.abs(body.x - p.x) > .5 || Math.abs(body.y - p.y) > .5 || Math.abs(aim - p.aim) > .03 || gun !== p.gun)) {
    lastWrite = now;
    update(playerPath(), { x: body.x, y: body.y, aim, gun }).catch(console.warn);
  }
}
function shoot(aim, now) {
  lastShot = now;
  const g = GUNS[gun], changes = {};
  for (let i = 0; i < g.n; i++) {
    const a = aim + (Math.random() - .5) * g.spread;
    changes[uid + "_" + Math.random().toString(36).slice(2, 9)] = {
      owner: uid, dmg: g.dmg, life: g.life, x: body.x + Math.cos(aim) * 14, y: body.y - 4 + Math.sin(aim) * 14,
      vx: Math.cos(a) * g.speed, vy: Math.sin(a) * g.speed, createdAt: serverNow()
    };
  }
  update(ref(db, "rooms/" + roomCode + "/bullets"), changes).catch(console.warn);
}
// Host-only. Uses update() on changed fields: a whole-room transaction gets
// cancelled whenever the host also writes its own movement or bullets.
async function simulate(dt) {
  if (busy) return;
  busy = true;
  const players = structuredClone(roomData.players || {}), changes = {};
  const score = [...(roomData.teamScore || [0, 0])];
  for (const [id, b] of Object.entries(roomData.bullets || {})) {
    let { x, y } = b, gone = serverNow() - b.createdAt > b.life;
    const steps = Math.ceil(dt / 16 * Math.hypot(b.vx, b.vy) / 10);
    for (let s = 0; s < steps && !gone; s++) {
      x += b.vx * dt / 16 / steps; y += b.vy * dt / 16 / steps;
      gone = x < 0 || x > WORLD.w || y < 0 || y > WORLD.h || solid(x, y);
      if (gone) break;
      const hit = Object.entries(players).find(([pid, p]) => p.team !== players[b.owner]?.team && p.alive && Math.hypot(p.x - x, p.y - y) < 22);
      if (!hit) continue;
      const [pid, p] = hit;
      p.hp = Math.max(0, p.hp - b.dmg); p.alive = p.hp > 0; gone = true;
      changes["players/" + pid + "/hp"] = p.hp;
      changes["players/" + pid + "/alive"] = p.alive;
      if (!p.alive && players[b.owner]) {
        changes["players/" + b.owner + "/score"] = ++players[b.owner].score;
        score[players[b.owner].team]++;
        changes.teamScore = score;
        changes["players/" + pid + "/respawnAt"] = p.respawnAt = serverNow() + 3000;
      }
    }
    if (gone) changes["bullets/" + id] = null;
    else { changes["bullets/" + id + "/x"] = x; changes["bullets/" + id + "/y"] = y; }
  }
  for (const [id, p] of Object.entries(players)) {
    if (p.alive || !p.respawnAt || serverNow() < p.respawnAt) continue;
    const spot = SPOTS[Math.floor(Math.random() * 4)];
    for (const [k, v] of Object.entries({ x: spot[0], y: spot[1], hp: 100, alive: true, respawnAt: 0, spawn: serverNow() })) changes["players/" + id + "/" + k] = v;
  }
  const active = [0, 1].map(t => Object.values(players).some(p => p.team === t && !isStale(p)));
  const winner = score.findIndex((n, t) => n >= GOAL || !active[1 - t]);
  if (winner >= 0) { changes.status = "finished"; changes.winner = winner; }
  try { if (Object.keys(changes).length) await update(roomPath(), changes); }
  catch (e) { message("gameMessage", readableError(e)); }
  finally { busy = false; }
}
function circle(x, y, r, color) { ctx.beginPath(); ctx.fillStyle = color; ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); }
function poly(color, ...pts) {
  ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.closePath(); ctx.fillStyle = color; ctx.fill();
}
function soldier(id, p) {
  const at = id === uid && body ? body : p, a = anim[id] ||= { x: at.x, y: at.y, step: 0 };
  const moved = at.x - a.x, air = !LEDGES.some(([l, t, w]) => at.x > l && at.x < l + w && Math.abs(at.y + 20 - t) < 3);
  a.step += Math.abs(moved) * .12; a.x = at.x; a.y = at.y;
  const swing = air ? 4 : Math.sin(a.step) * 7, face = Math.cos(p.aim) < 0 ? -1 : 1, c = COLORS[p.team];
  const dark = p.team ? "#2766b0" : "#a93442", g = GUNS[p.gun] || GUNS[0];
  ctx.save(); ctx.translate(at.x, at.y); ctx.scale(face, 1);
  if (air) poly(Math.random() < .5 ? "#ffd23f" : "#ff7b25", [-14, 7], [-8, 7], [-11, 18 + Math.random() * 10]);
  poly("#59616e", [-15, -9], [-7, -11], [-7, 8], [-15, 6]);                 // jetpack
  for (const k of [-1, 1]) poly(k < 0 ? "#252b36" : "#343c4a", [-5, 5], [2, 5], [k * swing + 3, 20], [k * swing - 4, 20]); // legs
  poly(c, [-9, -10], [3, -11], [1, 7], [-7, 7]); poly(dark, [3, -11], [9, -7], [6, 7], [1, 7]); // torso facets
  poly("#f1c08c", [-6, -21], [5, -21], [7, -13], [1, -10], [-5, -13]);
  poly(c, [-9, -19], [-5, -27], [4, -27], [9, -19]); poly(dark, [4, -27], [9, -19], [2, -19]);   // helmet
  poly("#111", [2, -18], [5, -18], [5, -15], [2, -15]);
  ctx.translate(0, -4); ctx.rotate(Math.atan2(Math.sin(p.aim), Math.abs(Math.cos(p.aim))));
  poly("#c9d1dc", [0, -3], [g.len, -3], [g.len, 1], [8, 2], [6, 8], [2, 8], [2, 3]);              // gun
  poly("#f1c08c", [6, 0], [12, 0], [12, 5], [6, 5]);
  ctx.restore();
  ctx.textAlign = "center"; ctx.font = "bold 11px monospace"; ctx.fillStyle = id === uid ? "#ffe18b" : "#fff";
  ctx.fillText(p.name.slice(0, 9), at.x, at.y - 39);
  ctx.fillStyle = "#263247"; ctx.fillRect(at.x - 17, at.y - 35, 34, 4);
  ctx.fillStyle = c; ctx.fillRect(at.x - 17, at.y - 35, 34 * p.hp / 100, 4);
}
function draw() {
  poly("#182a4d", [0, 0], [960, 0], [960, 600], [0, 600]);
  poly("#233b63", [0, 600], [0, 390], [170, 250], [330, 430], [520, 270], [700, 420], [850, 290], [960, 380], [960, 600]);
  poly("#2b4a6f", [0, 600], [0, 500], [240, 390], [430, 520], [660, 410], [960, 510], [960, 600]);
  for (const [x, y, w, h] of LEDGES) {
    poly("#7b5137", [x, y], [x + w, y], [x + w - 10, y + h], [x + 10, y + h]);
    poly("#6fbf4a", [x, y], [x + w, y], [x + w - 4, y + 6], [x + 4, y + 6]);
  }
  for (const b of Object.values(roomData.bullets || {})) poly("#ffe18b", [b.x - b.vx, b.y - b.vy], [b.x + 3, b.y - 2], [b.x + 2, b.y + 3]);
  for (const [id, p] of playerEntries()) if (p.alive) soldier(id, p);
  ctx.textAlign = "center"; ctx.font = "bold 22px monospace"; ctx.fillStyle = "#fff";
  ctx.fillText("RED " + (roomData.teamScore?.[0] || 0) + "  :  " + (roomData.teamScore?.[1] || 0) + " BLUE", 480, 30);
  ctx.textAlign = "left"; ctx.font = "bold 14px monospace";
  ctx.fillText("GUN: " + GUNS[gun].name + "  (1-4 / tap here)", 14, 28);
  if (me() && !me().alive) { ctx.textAlign = "center"; ctx.fillText("RESPAWNING…", 480, 300); }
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
  if (GUNS[e.key - 1]) gun = e.key - 1;
});
window.addEventListener("keyup", e => { keys[keyName(e)] = false; });
window.addEventListener("blur", () => { keys = {}; });
canvas.addEventListener("pointerdown", e => {
  canvas.setPointerCapture(e.pointerId);
  const at = point(e);
  if (at.x < 260 && at.y < 50) { gun = (gun + 1) % GUNS.length; return; }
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
