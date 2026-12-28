'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Node.js 24 can load a local .env file without adding dotenv as a dependency.
try {
  if (typeof process.loadEnvFile === 'function' && fs.existsSync(path.join(process.cwd(), '.env'))) {
    process.loadEnvFile(path.join(process.cwd(), '.env'));
  }
} catch (error) {
  console.error('[ENV] Could not load .env:', error.message);
}

const mineflayer = require('mineflayer');
const express = require('express');

const config = {
  host: process.env.MC_HOST || 'hypermc.mcsh.gg',
  port: Number.parseInt(process.env.MC_PORT || '25565', 10),
  username: process.env.MC_USERNAME || 'ggs',
  version: process.env.MC_VERSION || '1.21.11',
  auth: 'offline',
  authPassword: process.env.BOT_AUTH_PASSWORD || '',
  panelUsername: process.env.PANEL_USERNAME || '',
  panelPassword: process.env.PANEL_PASSWORD || '',
  httpPort: Number.parseInt(process.env.PORT || '3000', 10)
};

let enabled = false;
let bot = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let antiAfkTimer = null;
let stableTimer = null;
let lastLoginAt = 0;
let status = 'OFF';
let logs = [];

const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '10kb' }));

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  logs.push(line);
  if (logs.length > 150) logs = logs.slice(-150);
  broadcast({ type: 'log', line });
}

function broadcast(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) client.write(data);
}

const sseClients = new Set();

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requirePanelAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Basic\s+(.+)$/i);

  if (!config.panelUsername || !config.panelPassword || !match) {
    res.setHeader('WWW-Authenticate', 'Basic realm="HyperMc Bot Panel", charset="UTF-8"');
    return res.status(401).send('Authentication required');
  }

  let decoded = '';
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    decoded = '';
  }

  const separator = decoded.indexOf(':');
  const username = separator >= 0 ? decoded.slice(0, separator) : '';
  const password = separator >= 0 ? decoded.slice(separator + 1) : '';

  if (!safeEqual(username, config.panelUsername) || !safeEqual(password, config.panelPassword)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="HyperMc Bot Panel", charset="UTF-8"');
    return res.status(401).send('Invalid credentials');
  }

  next();
}

function publicStatus() {
  return {
    enabled,
    status,
    username: config.username,
    server: `${config.host}:${config.port}`,
    logs: logs.slice(-60)
  };
}

// UptimeRobot endpoint intentionally does not require panel authentication.
app.get('/ping', (_req, res) => {
  res.json({ ok: true, status });
});

app.use(requirePanelAuth);

app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HyperMc Bot Panel</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,Segoe UI,Arial,sans-serif}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#080d16;color:#e8f1ff;display:grid;place-items:center;padding:24px}
main{width:min(760px,100%);background:#101a29;border:1px solid #26374e;border-radius:18px;padding:26px;box-shadow:0 18px 60px #0008}
h1{margin:0 0 6px;font-size:25px}p{color:#9fb2ca;margin:0 0 22px}
.status{display:flex;align-items:center;gap:10px;background:#0a1220;border:1px solid #26374e;padding:14px;border-radius:12px;margin-bottom:18px}
.dot{width:10px;height:10px;border-radius:50%;background:#8493a7}.dot.on{background:#35d18a;box-shadow:0 0 12px #35d18a88}
#state{font-weight:700;letter-spacing:.04em}.server{margin-left:auto;color:#9fb2ca;font-size:13px}
.actions{display:flex;gap:10px;margin-bottom:20px}button{border:0;border-radius:10px;padding:11px 22px;font-weight:700;cursor:pointer}
#on{background:#00d9a0;color:#04140f}#off{background:#29394e;color:#e8f1ff}button:disabled{opacity:.45;cursor:not-allowed}
h2{font-size:14px;text-transform:uppercase;letter-spacing:.12em;color:#9fb2ca}
pre{height:310px;overflow:auto;background:#070c14;border:1px solid #26374e;border-radius:12px;padding:14px;white-space:pre-wrap;overflow-wrap:anywhere;color:#b8cce4;font-size:12px;line-height:1.55}
.small{font-size:12px;color:#7187a3;margin-top:12px}
</style>
</head>
<body><main>
<h1>HyperMc AFK Bot</h1><p>Connection control and live activity</p>
<div class="status"><span id="dot" class="dot"></span><span id="state">Loading…</span><span id="server" class="server"></span></div>
<div class="actions"><button id="on">TURN ON</button><button id="off">TURN OFF</button></div>
<h2>Live logs</h2><pre id="logs" aria-live="polite">Connecting to status stream…</pre>
<div class="small">Keep this panel private. The /ping endpoint is public for uptime monitoring.</div>
</main>
<script>
const stateEl=document.querySelector('#state'),dot=document.querySelector('#dot');
const logsEl=document.querySelector('#logs'),onBtn=document.querySelector('#on'),offBtn=document.querySelector('#off');
function render(s){stateEl.textContent=s.status;dot.classList.toggle('on',s.enabled);
document.querySelector('#server').textContent=s.server||'';
onBtn.disabled=!!s.enabled;offBtn.disabled=!s.enabled;
if(Array.isArray(s.logs)){logsEl.textContent=s.logs.join('\\n');logsEl.scrollTop=logsEl.scrollHeight;}}
async function refresh(){try{const r=await fetch('/api/status');if(r.ok)render(await r.json());}catch{}}
async function action(which){onBtn.disabled=offBtn.disabled=true;try{const r=await fetch('/api/'+which,{method:'POST'});if(!r.ok)throw new Error(await r.text());render(await r.json());}catch(e){alert('Request failed: '+e.message);}finally{refresh();}}
onBtn.addEventListener('click',()=>action('on'));offBtn.addEventListener('click',()=>action('off'));
const events=new EventSource('/events');events.onmessage=e=>{const d=JSON.parse(e.data);
if(d.type==='log'){logsEl.textContent+=(logsEl.textContent?'\\n':'')+d.line;logsEl.scrollTop=logsEl.scrollHeight;}
if(d.type==='status')render(d.data);};
refresh();setInterval(refresh,5000);
</script>
</body></html>`);
});

app.get('/api/status', (_req, res) => res.json(publicStatus()));

app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  sseClients.add(res);
  res.write(`data: ${JSON.stringify({ type: 'status', data: publicStatus() })}\n\n`);
  req.on('close', () => sseClients.delete(res));
});

function sendLogin(currentBot, reason) {
  if (!enabled || bot !== currentBot) return;
  if (!config.authPassword) {
    log('[AUTH] BOT_AUTH_PASSWORD is empty; cannot send AuthMe login.');
    return;
  }

  const now = Date.now();
  if (now - lastLoginAt < 6000) return;
  lastLoginAt = now;

  // Never print the actual password or the command containing it.
  log(`[AUTH] Sending /login ******** (${reason}).`);
  try {
    currentBot.chat(`/login ${config.authPassword}`);
  } catch (error) {
    log(`[AUTH] Could not send login command: ${error.message}`);
  }
}

function clearBotTimers() {
  if (antiAfkTimer) clearInterval(antiAfkTimer);
  if (stableTimer) clearTimeout(stableTimer);
  antiAfkTimer = null;
  stableTimer = null;
}

function scheduleReconnect() {
  if (!enabled || reconnectTimer) return;
  const delay = Math.min(10000 * (2 ** reconnectAttempts), 120000);
  reconnectAttempts = Math.min(reconnectAttempts + 1, 4);
  status = 'RECONNECTING';
  log(`[BOT] Reconnecting in ${Math.round(delay / 1000)} seconds.`);
  broadcast({ type: 'status', data: publicStatus() });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBot();
  }, delay);
}

function connectBot() {
  if (!enabled || bot) return;

  status = 'CONNECTING';
  broadcast({ type: 'status', data: publicStatus() });
  log(`[BOT] Connecting to ${config.host}:${config.port} as ${config.username}.`);

  let currentBot;
  try {
    currentBot = mineflayer.createBot({
      host: config.host,
      port: config.port,
      username: config.username,
      version: config.version,
      auth: config.auth,
      hideErrors: true
    });
  } catch (error) {
    log(`[BOT] Could not create bot: ${error.message}`);
    scheduleReconnect();
    return;
  }

  bot = currentBot;

  currentBot.on('spawn', () => {
    if (bot !== currentBot || !enabled) return;
    status = 'ONLINE';
    log('[BOT] Spawned and connected.');
    broadcast({ type: 'status', data: publicStatus() });

    // Initial AuthMe login attempt, 2.5 seconds after spawn.
    setTimeout(() => sendLogin(currentBot, 'spawn delay'), 2500);

    antiAfkTimer = setInterval(() => {
      if (bot !== currentBot || !enabled || !currentBot.entity) return;
      try {
        const yaw = currentBot.entity.yaw + (Math.random() - 0.5) * 1.2;
        const pitch = Math.max(-0.35, Math.min(0.35, currentBot.entity.pitch + (Math.random() - 0.5) * 0.25));
        currentBot.look(yaw, pitch, true).catch(() => {});
        currentBot.swingArm('right');
        currentBot.setControlState('jump', true);
        setTimeout(() => {
          if (bot === currentBot) currentBot.setControlState('jump', false);
        }, 450);
      } catch (error) {
        log(`[AFK] Action skipped: ${error.message}`);
      }
    }, 30000);

    stableTimer = setTimeout(() => { reconnectAttempts = 0; }, 60000);
  });

  currentBot.on('messagestr', (message) => {
    const text = String(message || '');
    if (/\b(login|log in|authenticate|password)\b/i.test(text) &&
        !/logged in|login successful|successfully logged/i.test(text)) {
      sendLogin(currentBot, 'server prompt');
    }
  });

  currentBot.on('resourcePack', () => {
    // Do not auto-accept packs; safely acknowledge the event without changing client settings.
    log('[BOT] Server offered a resource pack; ignored safely.');
  });

  currentBot.on('death', () => {
    if (bot !== currentBot) return;
    log('[BOT] Died; requesting respawn.');
    try { currentBot.respawn(); } catch (error) { log(`[BOT] Respawn request failed: ${error.message}`); }
  });

  currentBot.on('error', (error) => {
    const message = String(error?.message || error || '');
    if (/Parse error for|PartialReadError|array size is abnormally large/i.test(message)) return;
    log(`[BOT] Error: ${message}`);
  });

  currentBot.on('kicked', (reason) => {
    if (bot === currentBot) log(`[BOT] Kicked: ${String(reason).slice(0, 300)}`);
  });

  currentBot.on('end', (reason) => {
    if (bot !== currentBot) return;
    bot = null;
    clearBotTimers();
    log(`[BOT] Disconnected${reason ? `: ${String(reason).slice(0, 200)}` : ''}.`);
    if (enabled) scheduleReconnect();
    else {
      status = 'OFF';
      broadcast({ type: 'status', data: publicStatus() });
    }
  });
}

function turnOn() {
  if (enabled) return;
  enabled = true;
  lastLoginAt = 0;
  log('[PANEL] Bot turned ON.');
  connectBot();
  broadcast({ type: 'status', data: publicStatus() });
}

function turnOff() {
  if (!enabled && !bot) return;
  enabled = false;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  clearBotTimers();

  const currentBot = bot;
  bot = null;
  status = 'OFF';
  if (currentBot) {
    try { currentBot.quit('Bot turned off from panel'); } catch {}
  }
  log('[PANEL] Bot turned OFF.');
  broadcast({ type: 'status', data: publicStatus() });
}

app.post('/api/on', (_req, res) => {
  turnOn();
  res.json(publicStatus());
});

app.post('/api/off', (_req, res) => {
  turnOff();
  res.json(publicStatus());
});

const server = app.listen(config.httpPort, '0.0.0.0', () => {
  log(`[HTTP] Panel listening on port ${config.httpPort}.`);
  log(`[HTTP] Public health check: /ping. Panel root requires Basic Auth.`);
});

process.on('SIGINT', () => {
  turnOff();
  server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  turnOff();
  server.close(() => process.exit(0));
});
