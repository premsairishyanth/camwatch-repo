const express = require("express");
const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const selfsigned = require("selfsigned");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
/** Plain HTTP port for viewer pages (multiview, solo, switch-view, team-switch-view). Ignored when USE_HTTP=1. */
const VIEW_HTTP_PORT = Number(process.env.VIEW_HTTP_PORT) || 3001;

/** Set to `1` to use plain HTTP only (camera works on localhost only, not on LAN IP). */
const USE_HTTP = process.env.USE_HTTP === "1" || process.env.USE_HTTP === "true";

app.use(express.json());

/** CORS: viewer pages on HTTP may fetch APIs on HTTPS (different port). */
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

if (!USE_HTTP) {
  app.use((req, res, next) => {
    const raw = req.path || (req.url && req.url.split("?")[0]) || "";
    const pathOnly = raw.split("?")[0];
    if (req.secure) {
      if (
        pathOnly === "/multiview" ||
        pathOnly === "/solo" ||
        pathOnly === "/switch-view" ||
        pathOnly === "/team-switch-view" ||
        pathOnly === "/player-auto" ||
        pathOnly.startsWith("/player-auto/")
      ) {
        const host = (req.get("host") || "localhost").split(":")[0];
        const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
        return res.redirect(302, `http://${host}:${VIEW_HTTP_PORT}${pathOnly}${qs}`);
      }
      next();
      return;
    }
    if (
      pathOnly === "/multiview" ||
      pathOnly === "/solo" ||
      pathOnly === "/switch-view" ||
      pathOnly === "/team-switch-view" ||
      pathOnly === "/player-auto" ||
      pathOnly.startsWith("/player-auto/")
    ) {
      next();
      return;
    }
    if (
      pathOnly === "/admin" ||
      pathOnly === "/member" ||
      pathOnly === "/switch-control" ||
      pathOnly === "/team-control" ||
      pathOnly.startsWith("/api/")
    ) {
      const host = (req.get("host") || "localhost").split(":")[0];
      return res
        .status(403)
        .type("text/plain")
        .send(
          `This URL is only available over HTTPS on port ${PORT}. Open https://${host}:${PORT}${pathOnly}`
        );
    }
    if (pathOnly.startsWith("/socket.io")) {
      return res
        .status(404)
        .type("text/plain")
        .send(
          `Socket.IO is on the HTTPS port only. Viewer pages load it from the main origin (see /multiview).`
        );
    }
    return res.status(404).type("text/plain").send("Not found");
  });
}

// In-memory store
const validTokens = new Set();   // tokens admin has generated
const tokenMeta = new Map();     // token -> { slot } from bulk generator
const bulkSessionTokens = new Set(); // last bulk batch; cleared on next bulk generate
const tokenAliases = new Map();  // token -> display name (set from admin “pair names”)
/** team index 1..N -> display label (e.g. “Red Dragons”) */
const teamLabels = new Map();
let bulkTeamCount = 0;
let bulkPlayersPerTeam = 0;
/** Fetched by React auto viewer; set only from Control Room */
let playerNameApiUrl = "http://localhost:4000/getplayername";
const activeMembers = new Map();  // token -> { socketId, name, joinedAt, slot?, displayName? }
const adminSockets = new Set();   // admin socket ids

/** Set in start() — used to broadcast session layout/label changes to all clients */
let ioRef = null;

function buildBulkSessionState() {
  if (bulkTeamCount < 1 || bulkPlayersPerTeam < 1) {
    return { active: false };
  }
  const slots = [];
  for (const token of bulkSessionTokens) {
    const m = tokenMeta.get(token);
    if (m) {
      const alias = tokenAliases.get(token);
      const teamNum = m.team != null ? m.team : null;
      const fallback =
        teamNum != null && m.player != null
          ? `Team ${teamNum} · P${m.player} · #${m.slot}`
          : `Slot #${m.slot}`;
      slots.push({
        token,
        slot: m.slot,
        team: m.team,
        player: m.player,
        label: alias && String(alias).trim() ? String(alias).trim() : fallback
      });
    }
  }
  slots.sort((a, b) => a.slot - b.slot);
  const teamLabelsArr = Array.from({ length: bulkTeamCount }, (_, i) => teamLabels.get(i + 1) || `Team ${i + 1}`);
  return {
    active: true,
    teamCount: bulkTeamCount,
    playersPerTeam: bulkPlayersPerTeam,
    totalSlots: bulkTeamCount * bulkPlayersPerTeam,
    teamLabels: teamLabelsArr,
    slots
  };
}

function emitSessionBulkState() {
  if (!ioRef) return;
  const base = buildBulkSessionState();
  const members = [];
  activeMembers.forEach((info, token) => {
    members.push({ token, ...info });
  });
  ioRef.emit("session:bulk-state", { ...base, members });
}

function normalizePlayerName(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parsePlayerNameFromRemoteBody(text, contentTypeHeader) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const ct = contentTypeHeader || "";
  if (ct.includes("application/json") || raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const j = JSON.parse(raw);
      if (typeof j === "string") return j.trim();
      const v =
        j.name ??
        j.playerName ??
        j.playername ??
        j.player ??
        j.value ??
        j.label;
      if (v != null && String(v).trim()) return String(v).trim();
    } catch (_) {
      /* fall through */
    }
  }
  return raw.split(/\r?\n/)[0].trim();
}

/** Match external player name to bulk token (paired names, live names, Team · Player labels). */
function resolvePlayerNameToToken(rawName) {
  const target = normalizePlayerName(rawName);
  if (!target) return null;

  for (const token of bulkSessionTokens) {
    const meta = tokenMeta.get(token) || {};
    const alias = tokenAliases.get(token);
    const member = activeMembers.get(token);
    const candidates = [];
    if (alias && String(alias).trim()) candidates.push(normalizePlayerName(alias));
    if (member && member.name) candidates.push(normalizePlayerName(member.name));
    if (member && member.displayName) candidates.push(normalizePlayerName(member.displayName));
    if (meta.team != null && meta.player != null) {
      const tl = teamLabels.get(meta.team) || `Team ${meta.team}`;
      candidates.push(normalizePlayerName(`${tl} · Player ${meta.player}`));
      candidates.push(normalizePlayerName(`Team ${meta.team} · Player ${meta.player}`));
    }
    for (const c of candidates) {
      if (c === target) return { token, match: "exact" };
    }
  }

  if (target.length < 2) return null;
  const fuzzy = [];
  for (const token of bulkSessionTokens) {
    const meta = tokenMeta.get(token) || {};
    const alias = tokenAliases.get(token);
    const member = activeMembers.get(token);
    const labels = [];
    if (alias && String(alias).trim()) labels.push(normalizePlayerName(alias));
    if (member && member.name) labels.push(normalizePlayerName(member.name));
    if (member && member.displayName) labels.push(normalizePlayerName(member.displayName));
    for (const lab of labels) {
      if (!lab) continue;
      if (lab.includes(target) || target.includes(lab)) {
        fuzzy.push({ token, labLen: lab.length });
        break;
      }
    }
  }
  if (fuzzy.length === 0) return null;
  fuzzy.sort((a, b) => a.labLen - b.labLen);
  return { token: fuzzy[0].token, match: "fuzzy" };
}

// React build: /player-auto → /player-auto/
app.use((req, res, next) => {
  if (req.path === "/player-auto") {
    return res.redirect(301, "/player-auto/");
  }
  next();
});

// Serve static files
app.use(express.static(path.join(__dirname, "public")));

function sendViewerHtml(req, res, filename) {
  const hostname = (req.get("host") || "localhost").split(":")[0];
  const mainOrigin = USE_HTTP ? `http://${hostname}:${PORT}` : `https://${hostname}:${PORT}`;
  let html = fs.readFileSync(path.join(__dirname, "public", filename), "utf8");
  html = html.replace(/__CAMWATCH_MAIN_ORIGIN__/g, mainOrigin);
  res.type("html").send(html);
}

// Route: admin panel
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "public/admin/index.html"));
});

// Route: member page (token in query string)
app.get("/member", (req, res) => {
  res.sendFile(path.join(__dirname, "public/member/index.html"));
});

// Fullscreen video wall — HTTP viewer port when using HTTPS main (see startup logs)
app.get("/multiview", (req, res) => {
  sendViewerHtml(req, res, "multiview.html");
});

// Single-slot 16:9 wall viewer (?token=…)
app.get("/solo", (req, res) => {
  sendViewerHtml(req, res, "solo.html");
});

// Director: button grid (HTTPS) — pick which feed goes to /switch-view
app.get("/switch-control", (req, res) => {
  res.sendFile(path.join(__dirname, "public/switch-control.html"));
});

// Fullscreen output for the feed selected on /switch-control
app.get("/switch-view", (req, res) => {
  sendViewerHtml(req, res, "switch-view.html");
});

// Team director: one button per team (HTTPS)
app.get("/team-control", (req, res) => {
  res.sendFile(path.join(__dirname, "public/team-control.html"));
});

// Grid of all players in the selected team (HTTP viewer port)
app.get("/team-switch-view", (req, res) => {
  sendViewerHtml(req, res, "team-switch-view.html");
});

// --- REST Routes ---

// Admin: generate a new invite link
app.post("/api/generate-link", (req, res) => {
  const { adminSecret } = req.body;
  // Simple shared secret — change this in production!
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const token = uuidv4();
  validTokens.add(token);
  const link = `${req.protocol}://${req.get("host")}/member?token=${token}`;
  res.json({ token, link });
});

// Admin: generate team × players invite links (grid: Team 1 players 1..N, Team 2, …)
// Reuses the same token / URL for each (team, player) seat that still exists after a resize;
// only new seats get new tokens; removed seats invalidate their tokens.
app.post("/api/generate-bulk-links", (req, res) => {
  const { adminSecret, teamCount, playersPerTeam, teamNames } = req.body;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const tc = parseInt(teamCount, 10);
  const pp = parseInt(playersPerTeam, 10);
  if (Number.isNaN(tc) || Number.isNaN(pp) || tc < 1 || tc > 64 || pp < 1 || pp > 64) {
    return res.status(400).json({ error: "teamCount and playersPerTeam must be 1–64 each" });
  }
  const total = tc * pp;
  if (total > 500) {
    return res.status(400).json({ error: "teams × players must be at most 500 total" });
  }

  const prevLabels = new Map(teamLabels);
  const optionalNames = Array.isArray(teamNames) ? teamNames : null;

  /** Existing invite token for this seat from the previous grid (same Team # + Player #). */
  const seatToToken = new Map();
  for (const token of bulkSessionTokens) {
    const m = tokenMeta.get(token);
    if (m && m.team != null && m.player != null) {
      seatToToken.set(`${m.team}:${m.player}`, token);
    }
  }

  const tokensToRemove = new Set(bulkSessionTokens);
  bulkTeamCount = tc;
  bulkPlayersPerTeam = pp;

  teamLabels.clear();
  for (let i = 1; i <= tc; i++) {
    const raw = optionalNames && optionalNames[i - 1] != null ? String(optionalNames[i - 1]).trim() : "";
    if (raw) {
      teamLabels.set(i, raw);
    } else if (prevLabels.has(i)) {
      teamLabels.set(i, prevLabels.get(i));
    } else {
      teamLabels.set(i, `Team ${i}`);
    }
  }

  const host = `${req.protocol}://${req.get("host")}`;
  const links = [];
  let slot = 0;
  const newBulkSet = new Set();

  for (let team = 1; team <= tc; team++) {
    for (let player = 1; player <= pp; player++) {
      slot++;
      const key = `${team}:${player}`;
      let token = seatToToken.get(key);
      if (token) {
        tokensToRemove.delete(token);
      } else {
        token = uuidv4();
        validTokens.add(token);
      }
      tokenMeta.set(token, { slot, team, player });
      newBulkSet.add(token);
      const alias = tokenAliases.get(token);
      links.push({
        token,
        slot,
        team,
        player,
        link: `${host}/member?token=${encodeURIComponent(token)}`,
        alias: alias != null && String(alias).trim() ? String(alias).trim() : null
      });
    }
  }

  for (const t of tokensToRemove) {
    validTokens.delete(t);
    tokenMeta.delete(t);
    tokenAliases.delete(t);
    const info = activeMembers.get(t);
    if (info && info.socketId && ioRef) {
      const sock = ioRef.sockets.sockets.get(info.socketId);
      if (sock) sock.disconnect(true);
    } else {
      activeMembers.delete(t);
    }
  }

  bulkSessionTokens.clear();
  for (const t of newBulkSet) {
    bulkSessionTokens.add(t);
  }

  const teamLabelsArr = Array.from({ length: tc }, (_, i) => teamLabels.get(i + 1));
  res.json({ teamCount: tc, playersPerTeam: pp, count: total, links, teamLabels: teamLabelsArr });
  emitSessionBulkState();
});

// Admin: rename teams for the current bulk session (same length as bulkTeamCount)
app.post("/api/set-team-labels", (req, res) => {
  const { adminSecret, labels } = req.body;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!Array.isArray(labels) || labels.length !== bulkTeamCount || bulkTeamCount < 1) {
    return res.status(400).json({ error: "labels array must match current team count" });
  }
  for (let i = 0; i < labels.length; i++) {
    const raw = String(labels[i] || "").trim();
    teamLabels.set(i + 1, raw || `Team ${i + 1}`);
  }
  const teamLabelsArr = Array.from({ length: bulkTeamCount }, (_, i) => teamLabels.get(i + 1));
  res.json({ ok: true, teamLabels: teamLabelsArr });
  emitSessionBulkState();
});

// Admin multiview: layout for current bulk batch (ordered slots)
app.get("/api/bulk-session-info", (req, res) => {
  const adminSecret = req.query.adminSecret;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const payload = buildBulkSessionState();
  if (!payload.active) {
    return res.json({ active: false });
  }
  return res.json(payload);
});

// Solo / OBS embed: validate participant token without admin secret (token is the credential)
app.get("/api/solo-session-info", (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token.trim() : "";
  if (!token || !validTokens.has(token)) {
    return res.json({ ok: false });
  }
  const inBulk = bulkSessionTokens.has(token);
  if (bulkTeamCount >= 1 && bulkPlayersPerTeam >= 1) {
    if (!inBulk) {
      return res.json({ ok: false });
    }
    return res.json({ ok: true, bulkLayout: true });
  }
  return res.json({ ok: true, bulkLayout: false });
});

// For Control Room: build http:// viewer links while admin stays on https://
app.get("/api/public-config", (req, res) => {
  const hostname = (req.get("host") || "localhost").split(":")[0];
  if (USE_HTTP) {
    const origin = `http://${hostname}:${PORT}`;
    return res.json({
      mainHttpsOrigin: origin,
      viewHttpOrigin: origin,
      switchControlUrl: `${origin}/switch-control`,
      switchViewUrl: `${origin}/switch-view`,
      teamControlUrl: `${origin}/team-control`,
      teamSwitchViewUrl: `${origin}/team-switch-view`,
      playerAutoReactUrl: `${origin}/player-auto/`
    });
  }
  if (!req.secure) {
    return res.status(403).json({ error: "Use HTTPS for the admin panel" });
  }
  res.json({
    mainHttpsOrigin: `https://${hostname}:${PORT}`,
    viewHttpOrigin: `http://${hostname}:${VIEW_HTTP_PORT}`,
    switchControlUrl: `https://${hostname}:${PORT}/switch-control`,
    switchViewUrl: `http://${hostname}:${VIEW_HTTP_PORT}/switch-view`,
    teamControlUrl: `https://${hostname}:${PORT}/team-control`,
    teamSwitchViewUrl: `http://${hostname}:${VIEW_HTTP_PORT}/team-switch-view`,
    playerAutoReactUrl: `http://${hostname}:${VIEW_HTTP_PORT}/player-auto/`
  });
});

// Admin: map a display name (from pair names / live feed) to a bulk-session token — used by React auto-switch page
app.post("/api/resolve-player-by-name", (req, res) => {
  const { adminSecret, name } = req.body || {};
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (bulkTeamCount < 1 || bulkPlayersPerTeam < 1) {
    return res.json({ ok: false, reason: "no_bulk_session" });
  }
  const result = resolvePlayerNameToToken(name);
  if (!result) {
    return res.json({ ok: false, reason: "no_match" });
  }
  return res.json({ ok: true, token: result.token, match: result.match });
});

async function fetchExternalPlayerNameFromUrl(targetUrl) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(targetUrl, {
      method: "GET",
      headers: { Accept: "application/json, text/plain, */*" },
      signal: ac.signal,
      redirect: "follow"
    });
    const text = await r.text();
    const ct = r.headers.get("content-type") || "";
    const name = parsePlayerNameFromRemoteBody(text, ct);
    return { ok: true, name, status: r.status };
  } finally {
    clearTimeout(timer);
  }
}

app.get("/api/fetch-external-player-name", async (req, res) => {
  const adminSecret = req.query.adminSecret;
  const url = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: "Invalid url" });
  }
  try {
    const out = await fetchExternalPlayerNameFromUrl(url);
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/fetch-external-player-name", async (req, res) => {
  const { adminSecret, url } = req.body || {};
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const u = typeof url === "string" ? url.trim() : "";
  if (!u || !/^https?:\/\//i.test(u)) {
    return res.status(400).json({ error: "Invalid url" });
  }
  try {
    const out = await fetchExternalPlayerNameFromUrl(u);
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Control Room: read / set URL used by GET /api/poll-player-name (React viewer has no URL field)
app.get("/api/player-name-api-url", (req, res) => {
  const adminSecret = req.query.adminSecret;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return res.json({ url: playerNameApiUrl || "" });
});

app.post("/api/set-player-name-api-url", (req, res) => {
  const { adminSecret, url } = req.body || {};
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const u = typeof url === "string" ? url.trim() : "";
  if (u && !/^https?:\/\//i.test(u)) {
    return res.status(400).json({ error: "Invalid url" });
  }
  playerNameApiUrl = u || "";
  return res.json({ ok: true, url: playerNameApiUrl });
});

/** React auto viewer: current player name from server-configured URL (no URL in browser) */
app.get("/api/poll-player-name", async (req, res) => {
  const adminSecret = req.query.adminSecret;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const u = playerNameApiUrl && String(playerNameApiUrl).trim();
  if (!u || !/^https?:\/\//i.test(u)) {
    return res.json({ ok: true, name: "" });
  }
  try {
    const out = await fetchExternalPlayerNameFromUrl(u);
    return res.json({ ok: true, name: out.name || "" });
  } catch (e) {
    return res.json({ ok: false, name: "", error: String(e.message || e) });
  }
});

// Member: validate token before joining
app.get("/api/validate-token", (req, res) => {
  const { token } = req.query;
  if (!token || !validTokens.has(token)) {
    return res.json({ valid: false });
  }
  const meta = tokenMeta.get(token);
  const alias = tokenAliases.get(token);
  const teamNum = meta && meta.team != null ? meta.team : null;
  res.json({
    valid: true,
    slot: meta && meta.slot != null ? meta.slot : null,
    team: teamNum,
    player: meta && meta.player != null ? meta.player : null,
    teamLabel: teamNum != null ? teamLabels.get(teamNum) || `Team ${teamNum}` : null,
    assignedName: alias != null ? alias : null
  });
});

// Admin: save display name per token (paired list: line 1 → link #1, etc.)
app.post("/api/set-token-aliases", (req, res) => {
  const { adminSecret, pairs } = req.body;
  if (adminSecret !== "admin123") {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!Array.isArray(pairs)) {
    return res.status(400).json({ error: "pairs must be an array" });
  }
  let applied = 0;
  for (const p of pairs) {
    if (!p || !p.token || !validTokens.has(p.token)) continue;
    const alias = String(p.alias || "").trim();
    if (alias) {
      tokenAliases.set(p.token, alias);
      applied++;
    } else {
      tokenAliases.delete(p.token);
    }
  }
  res.json({ ok: true, applied });
  emitSessionBulkState();
});

function lanIPv4Addresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const v4 = net.family === "IPv4" || net.family === 4;
      if (v4 && !net.internal) out.push(net.address);
    }
  }
  return out;
}

function registerSocketHandlers(io) {
  /** Multiview socket id — used to route "wall" vs "control" WebRTC so both can receive video. */
  let wallViewerSocketId = null;
  /** Fullscreen switch-view page (receives switchboard:focus). */
  let switchboardViewSocketId = null;
  /** Last token chosen on the director control page (replay when switch-view connects). */
  let switchboardLastToken = null;
  /** Team grid view page (receives teamboard:focus). */
  let teamboardViewSocketId = null;
  /** Last team index (1..N) chosen on team control (replay when team-switch-view connects). */
  let teamboardLastTeam = null;

  function emitMemberOfferOrIce(event, payload) {
    const branch = payload.branch === "wall" ? "wall" : "control";
    const out = { ...payload, branch };
    if (branch === "wall") {
      if (wallViewerSocketId) {
        const s = io.sockets.sockets.get(wallViewerSocketId);
        if (s && s.connected) {
          io.to(wallViewerSocketId).emit(event, out);
        }
      }
      return;
    }
    if (wallViewerSocketId) {
      const s = io.sockets.sockets.get(wallViewerSocketId);
      if (s && s.connected) {
        io.to("admins").except(wallViewerSocketId).emit(event, out);
        return;
      }
      wallViewerSocketId = null;
    }
    io.to("admins").emit(event, out);
  }

  io.on("connection", (socket) => {
    console.log("Socket connected:", socket.id);

    // Admin joins (must match REST admin secret — same as /api/generate-*)
    socket.on("admin:join", ({ adminSecret: secret, wall, soloToken, switchboardView, teamboardView } = {}) => {
      const st = typeof soloToken === "string" ? soloToken.trim() : "";
      let soloEmbed = false;
      if (wall === true && st && validTokens.has(st)) {
        if (bulkTeamCount >= 1 && bulkPlayersPerTeam >= 1) {
          soloEmbed = bulkSessionTokens.has(st);
        } else {
          soloEmbed = true;
        }
      }
      if (!soloEmbed && secret !== "admin123") {
        socket.emit("admin:auth-fail", { message: "Invalid admin password or solo token" });
        socket.disconnect(true);
        return;
      }
      adminSockets.add(socket.id);
      socket.join("admins");
      socket.data.wallViewer = wall === true;
      socket.data.switchboardView = wall === true && switchboardView === true;
      socket.data.teamboardView = wall === true && teamboardView === true;
      if (wall === true) {
        wallViewerSocketId = socket.id;
        console.log("Primary video viewer (wall):", socket.id);
      }
      if (socket.data.switchboardView) {
        switchboardViewSocketId = socket.id;
        console.log("Switchboard view (fullscreen output):", socket.id);
      }
      if (socket.data.teamboardView) {
        teamboardViewSocketId = socket.id;
        console.log("Teamboard view (team grid):", socket.id);
      }
      console.log("Admin joined:", socket.id);
      socket.emit("admin:auth-ok");

      // Do not emit viewer:request-offer here — it ran on every admin tab and forced all members to
      // recreate peer connections (looked like disconnects when opening multiview/solo). Members
      // refresh offers via member:join, admin:request-member-offer, or wall disconnect instead.

      if (socket.data.switchboardView && switchboardLastToken && validTokens.has(switchboardLastToken)) {
        socket.emit("switchboard:focus", { token: switchboardLastToken });
      }

      if (
        socket.data.teamboardView &&
        teamboardLastTeam != null &&
        teamboardLastTeam >= 1 &&
        teamboardLastTeam <= bulkTeamCount
      ) {
        socket.emit("teamboard:focus", { team: teamboardLastTeam });
      }

      const members = [];
      activeMembers.forEach((info, token) => {
        members.push({ token, ...info });
      });
      socket.emit("admin:members", members);
    });

    /** After admin:auth-ok, each admin tab requests this once so members re-offer (new control viewers). */
    socket.on("admin:request-member-offers", () => {
      if (!adminSockets.has(socket.id)) return;
      io.to("members").emit("viewer:request-offer", {
        hasWallViewer: Boolean(wallViewerSocketId)
      });
    });

    socket.on("member:join", ({ token, name }) => {
      if (!validTokens.has(token)) {
        socket.emit("member:error", { message: "Invalid or expired token." });
        return;
      }

      const meta = tokenMeta.get(token) || {};
      const alias = tokenAliases.get(token);
      const tnum = meta.team != null ? meta.team : null;
      const teamLabel = tnum != null ? teamLabels.get(tnum) || `Team ${tnum}` : null;
      const memberInfo = {
        socketId: socket.id,
        name: name || "Anonymous",
        joinedAt: new Date().toISOString(),
        ...(meta.slot != null ? { slot: meta.slot } : {}),
        ...(meta.team != null ? { team: meta.team } : {}),
        ...(meta.player != null ? { player: meta.player } : {}),
        ...(teamLabel ? { teamLabel } : {}),
        ...(alias ? { displayName: alias } : {})
      };
      activeMembers.set(token, memberInfo);
      socket.data.token = token;
      socket.join("members");

      socket.emit("member:joined", { ok: true });
      socket.emit("viewer:request-offer", {
        hasWallViewer: Boolean(wallViewerSocketId)
      });

      io.to("admins").emit("admin:member-joined", { token, ...memberInfo });
      const label = alias || memberInfo.name;
      console.log(`Member joined: ${label} (token: ${token})`);
    });

    socket.on("webrtc:offer", ({ token, offer, branch }) => {
      console.log(`WebRTC offer from member (token: ${token}, branch: ${branch || "control"})`);
      emitMemberOfferOrIce("webrtc:offer", {
        token,
        socketId: socket.id,
        offer,
        branch
      });
    });

    socket.on("webrtc:answer", ({ targetSocketId, answer, branch }) => {
      console.log(`WebRTC answer to socket: ${targetSocketId}`);
      io.to(targetSocketId).emit("webrtc:answer", { answer, branch: branch || "control" });
    });

    socket.on("webrtc:ice-candidate", ({ token, candidate, targetSocketId, branch }) => {
      if (targetSocketId) {
        io.to(targetSocketId).emit("webrtc:ice-candidate", {
          candidate,
          branch: branch || "control"
        });
      } else {
        emitMemberOfferOrIce("webrtc:ice-candidate", {
          token,
          socketId: socket.id,
          candidate,
          branch
        });
      }
    });

    socket.on("member:camera-toggle", ({ token, active }) => {
      io.to("admins").emit("admin:camera-toggle", {
        token,
        socketId: socket.id,
        active
      });
    });

    socket.on("switchboard:set-focus", ({ token }) => {
      if (!adminSockets.has(socket.id)) return;
      if (socket.data.switchboardView || socket.data.teamboardView) return;
      const t = typeof token === "string" ? token.trim() : "";
      if (!t || !validTokens.has(t)) return;
      if (bulkTeamCount >= 1 && bulkPlayersPerTeam >= 1 && !bulkSessionTokens.has(t)) return;
      switchboardLastToken = t;
      if (switchboardViewSocketId) {
        io.to(switchboardViewSocketId).emit("switchboard:focus", { token: t });
      }
      io.to("members").emit("viewer:request-offer", {
        hasWallViewer: Boolean(wallViewerSocketId)
      });
    });

    /** Switch view / React auto page: ask members to re-send wall offers after local focus change */
    socket.on("wall:refocus", () => {
      if (!adminSockets.has(socket.id)) return;
      if (!socket.data.switchboardView) return;
      io.to("members").emit("viewer:request-offer", {
        hasWallViewer: Boolean(wallViewerSocketId)
      });
    });

    socket.on("teamboard:set-focus", ({ team }) => {
      if (!adminSockets.has(socket.id)) return;
      if (socket.data.teamboardView || socket.data.switchboardView) return;
      const tn = parseInt(team, 10);
      if (Number.isNaN(tn) || tn < 1 || tn > bulkTeamCount) return;
      teamboardLastTeam = tn;
      if (teamboardViewSocketId) {
        io.to(teamboardViewSocketId).emit("teamboard:focus", { team: tn });
      }
      io.to("members").emit("viewer:request-offer", {
        hasWallViewer: Boolean(wallViewerSocketId)
      });
    });

    socket.on("disconnect", () => {
      if (adminSockets.has(socket.id)) {
        adminSockets.delete(socket.id);
        console.log("Admin disconnected:", socket.id);
      }

      if (socket.id === wallViewerSocketId) {
        wallViewerSocketId = null;
        io.to("members").emit("viewer:request-offer", { hasWallViewer: false });
        console.log("Wall viewer left — members will re-offer for remaining admins");
      }

      if (socket.id === switchboardViewSocketId) {
        switchboardViewSocketId = null;
      }

      if (socket.id === teamboardViewSocketId) {
        teamboardViewSocketId = null;
      }

      if (socket.data.token) {
        const token = socket.data.token;
        activeMembers.delete(token);
        io.to("admins").emit("admin:member-left", { token, socketId: socket.id });
        console.log(`Member disconnected (token: ${token})`);
      }
    });
  });
}

async function start() {
  let io;

  if (USE_HTTP) {
    const server = http.createServer(app);
    io = new Server(server, { cors: { origin: "*" } });
    ioRef = io;
    registerSocketHandlers(io);
    server.listen(PORT, "0.0.0.0", () => {
      const proto = "http";
      console.log(`\n🎥 CamWatch listening on port ${PORT} (${proto.toUpperCase()}, all interfaces)`);
      console.log(`   Admin panel: ${proto}://localhost:${PORT}/admin`);
      console.log(`   Video wall:   ${proto}://localhost:${PORT}/multiview`);
      console.log(`   Solo view:    ${proto}://localhost:${PORT}/solo?token=…`);
      console.log(`   Director:     ${proto}://localhost:${PORT}/switch-control`);
      console.log(`   Switch view:  ${proto}://localhost:${PORT}/switch-view`);
      console.log(`   Team control: ${proto}://localhost:${PORT}/team-control`);
      console.log(`   Team view:    ${proto}://localhost:${PORT}/team-switch-view`);
      console.log(`   Admin secret: admin123`);
      console.log(`\n   HTTP mode: camera/mic only on localhost, not on http://<LAN-IP>\n`);
    });
    return;
  }

  const altNames = [
    { type: 2, value: "localhost" },
    { type: 7, ip: "127.0.0.1" },
    { type: 7, ip: "::1" }
  ];
  for (const ip of lanIPv4Addresses()) {
    altNames.push({ type: 7, ip });
  }

  const pems = await selfsigned.generate(
    [{ name: "commonName", value: "camwatch-local" }],
    {
      algorithm: "sha256",
      keySize: 2048,
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        { name: "subjectAltName", altNames }
      ]
    }
  );

  const httpsServer = https.createServer({ key: pems.private, cert: pems.cert }, app);
  const httpViewServer = http.createServer(app);

  io = new Server(httpsServer, { cors: { origin: "*" } });
  ioRef = io;
  registerSocketHandlers(io);

  httpsServer.listen(PORT, "0.0.0.0", () => {
    console.log(`\n🎥 CamWatch HTTPS (admin + members + WebRTC): port ${PORT}`);
    console.log(`   Admin panel: https://localhost:${PORT}/admin`);
    console.log(`   Member:      https://localhost:${PORT}/member?token=…`);
    console.log(`   Admin secret: admin123`);
    console.log(`\n   Browsers may show a certificate warning — Advanced → Continue (local dev cert).`);
    console.log(`\n   From another device on the same Wi‑Fi:`);
    for (const ip of lanIPv4Addresses()) {
      console.log(`   https://${ip}:${PORT}/admin`);
    }
  });

  httpViewServer.listen(VIEW_HTTP_PORT, "0.0.0.0", () => {
    console.log(`\n   HTTP viewer (multiview, solo, switch-view, player-auto React): port ${VIEW_HTTP_PORT}`);
    console.log(`   http://localhost:${VIEW_HTTP_PORT}/multiview`);
    console.log(`   http://localhost:${VIEW_HTTP_PORT}/solo?token=…`);
    console.log(`   http://localhost:${VIEW_HTTP_PORT}/switch-view`);
    console.log(`   http://localhost:${VIEW_HTTP_PORT}/team-switch-view`);
    console.log(`   http://localhost:${VIEW_HTTP_PORT}/player-auto/`);
    console.log(`   Director: https://localhost:${PORT}/switch-control`);
    console.log(`   Team dir: https://localhost:${PORT}/team-control`);
    console.log(`   (Control Room links use these URLs. Socket.IO stays on HTTPS ${PORT}.)`);
    console.log(`\n   Set VIEW_HTTP_PORT to change the viewer port (default ${VIEW_HTTP_PORT}).`);
    console.log(`   To use a single HTTP port for everything: set USE_HTTP=1\n`);
  });
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
