package dev.hearth.server.core

/** Self-contained status page served at `/` by the Android server. */
fun renderStatusPage(name: String): String {
    val safe = name
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&#39;")
    return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>$safe — Hearth server</title>
<style>
  :root { color-scheme: light dark; --accent: #d97706; --card: rgba(127,127,127,.12); }
  body { font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto; padding: 24px; max-width: 760px; }
  h1 { margin: 0 0 4px; font-size: 1.6rem; }
  .sub { opacity: .75; margin: 0 0 20px; }
  .card { background: var(--card); border-radius: 14px; padding: 16px 18px; margin-bottom: 16px; }
  code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .95em; word-break: break-all; }
  .pill { display: inline-block; width: .65em; height: .65em; border-radius: 50%; background: #9ca3af; margin-right: .4em; vertical-align: middle; }
  .pill.up { background: #16a34a; }
  h2 { font-size: .82rem; letter-spacing: .08em; text-transform: uppercase; opacity: .7; margin: 0 0 8px; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { padding: 6px 0; border-top: 1px solid rgba(127,127,127,.18); display: flex; justify-content: space-between; gap: 12px; }
  li:first-child { border-top: 0; }
  .muted { opacity: .65; }
</style>
</head>
<body>
  <h1><span class="pill up" id="dot"></span>$safe</h1>
  <p class="sub">Hearth server for games on this Wi-Fi. This page refreshes itself.</p>
  <div class="card">
    <h2>Connect your game</h2>
    <div>WebSocket URL: <span class="mono" id="ws">ws://&lt;this-server&gt;/ws</span></div>
    <div class="muted" style="margin-top:6px">Other devices: join the same Wi-Fi as this phone, then use the address shown in the Hearth app.</div>
  </div>
  <div class="card"><h2>Connected devices</h2><ul id="devices"><li class="muted">Loading…</li></ul></div>
  <div class="card"><h2>Channels</h2><ul id="channels"><li class="muted">Loading…</li></ul></div>
<script>
  document.getElementById('ws').textContent = 'ws://' + location.host + '/ws';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  async function refresh() {
    try {
      const h = await (await fetch('/health', { cache: 'no-store' })).json();
      document.getElementById('dot').className = 'pill up';
      const devs = document.getElementById('devices');
      devs.innerHTML = h.devices.length ? h.devices.map((d) =>
        '<li><span>' + esc(d.name || d.uuid.slice(0, 8)) + ' <span class="muted">' + esc(d.device || d.app || '') + '</span></span>' +
        '<span class="muted">' + d.channels.map(esc).join(', ') + '</span></li>').join('')
        : '<li class="muted">No devices yet. Open your game and connect to the WebSocket URL above.</li>';
      const chs = document.getElementById('channels');
      chs.innerHTML = h.channels.length ? h.channels.map((c) =>
        '<li><span class="mono">' + esc(c.name) + '</span><span class="muted">' + c.occupancy + ' online</span></li>').join('')
        : '<li class="muted">No active channels.</li>';
    } catch (e) {
      document.getElementById('dot').className = 'pill';
    }
  }
  refresh();
  setInterval(refresh, 3000);
</script>
</body>
</html>
"""
}
