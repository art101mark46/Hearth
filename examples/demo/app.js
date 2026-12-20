(() => {
  'use strict';

  const CHANNEL = 'lobby';
  const $ = (id) => document.getElementById(id);
  const els = {
    serverLine: $('server-line'),
    statusPill: $('status-pill'),
    joinCard: $('join-card'),
    nameInput: $('name-input'),
    nameBtn: $('name-btn'),
    messages: $('messages'),
    composer: $('composer'),
    messageInput: $('message-input'),
    sendBtn: $('send-btn'),
    occupancy: $('occupancy'),
    people: $('people'),
  };

  const store = {
    get(key) {
      try { return localStorage.getItem(key); } catch { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, value); } catch { /* private mode */ }
    },
  };

  let uuid = store.get('hearth.uuid');
  if (!uuid) {
    uuid = Hearth.generateUUID();
    store.set('hearth.uuid', uuid);
  }
  let name = (store.get('hearth.name') || '').trim();
  let client = null;
  let joined = false;
  const people = new Map(); // uuid -> { name, device }
  const hasHearth = typeof window.Hearth === 'function';

  // ---------------------------------------------------------------- rendering

  function displayName(person) {
    return (person && person.name) || 'Someone';
  }

  function initials(label) {
    const parts = String(label).trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    const chars = parts.length === 1 ? [...parts[0]].slice(0, 2) : [[...parts[0]][0], [...parts[parts.length - 1]][0]];
    return chars.join('').toUpperCase();
  }

  function scrollMessages() {
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function clearEmptyState() {
    const empty = $('messages-empty');
    if (empty) empty.remove();
  }

  function addSystem(text) {
    clearEmptyState();
    const li = document.createElement('li');
    li.className = 'sys';
    li.textContent = text;
    els.messages.append(li);
    trimMessages();
    scrollMessages();
  }

  function addMessage({ own, fromName, text }) {
    clearEmptyState();
    const li = document.createElement('li');
    li.className = own ? 'msg msg--own' : 'msg';

    const who = document.createElement('span');
    who.className = 'msg__who';
    who.textContent = own ? 'You' : fromName;

    const bubble = document.createElement('div');
    bubble.className = 'msg__bubble';
    bubble.textContent = text;

    li.append(who, bubble);
    els.messages.append(li);
    trimMessages();
    scrollMessages();
  }

  function trimMessages() {
    while (els.messages.children.length > 250) els.messages.firstElementChild.remove();
  }

  function renderPeople() {
    const list = [...people.values()].sort((a, b) => displayName(a).localeCompare(displayName(b)));
    els.occupancy.textContent = `${people.size} online`;
    els.people.replaceChildren();
    if (list.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = joined ? 'Nobody yet.' : 'Join to see who’s here.';
      els.people.append(li);
      return;
    }
    for (const person of list) {
      const li = document.createElement('li');
      li.className = 'person';
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.textContent = initials(displayName(person));
      avatar.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'person__name';
      label.textContent = displayName(person);
      if (person.uuid === uuid) {
        const you = document.createElement('span');
        you.className = 'person__you';
        you.textContent = 'you';
        label.append(you);
      }
      li.append(avatar, label);
      els.people.append(li);
    }
  }

  function setPill(state, text) {
    els.statusPill.className = `pill pill--${state}`;
    els.statusPill.textContent = text;
  }

  function setComposerEnabled(enabled) {
    els.messageInput.disabled = !enabled;
    els.sendBtn.disabled = !enabled;
    document.querySelectorAll('.chip').forEach((chip) => { chip.disabled = !enabled; });
  }

  // ---------------------------------------------------------------- actions

  async function refreshPeople() {
    if (!client || !client.connected) return;
    try {
      const here = await client.hereNow(CHANNEL);
      const seen = new Set();
      for (const occupant of here.occupants) {
        seen.add(occupant.uuid);
        people.set(occupant.uuid, { uuid: occupant.uuid, name: occupant.name, device: occupant.device });
      }
      for (const id of [...people.keys()]) if (!seen.has(id)) people.delete(id);
      renderPeople();
    } catch {
      /* the next presence event or reconnect will fix the list */
    }
  }

  async function sendMessage(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    if (!client || !client.connected) {
      addSystem('Not connected to the server yet — your message wasn’t sent.');
      return;
    }
    try {
      await client.publish({ channel: CHANNEL, message: { text, at: Date.now() } });
    } catch (err) {
      addSystem(`Couldn’t send that: ${err && err.message ? err.message : err}`);
    }
  }

  function messageText(message) {
    if (typeof message === 'string') return message;
    if (message && typeof message.text === 'string') return message.text;
    try { return JSON.stringify(message); } catch { return String(message); }
  }

  // ---------------------------------------------------------------- client

  function startClient() {
    if (!hasHearth) {
      setPill('offline', 'SDK missing');
      els.serverLine.textContent = 'Could not load /sdk/hearth.js';
      return;
    }
    if (client) {
      try { client.disconnect(); } catch { /* ignore */ }
    }
    people.clear();
    renderPeople();
    setPill('connecting', 'Connecting…');
    els.serverLine.textContent = `Finding ${location.host}…`;

    client = Hearth.fromLocation({
      uuid,
      name,
      device: guessDevice(),
      app: 'Hearth demo',
      reconnectMinDelayMs: 400,
      reconnectMaxDelayMs: 6000,
    });

    client.addListener({
      status(event) {
        if (event.category === 'connected' || event.category === 'reconnected') {
          const serverName = (event.server && event.server.name) || 'Hearth';
          setPill('connected', event.category === 'reconnected' ? 'Reconnected' : 'Connected');
          els.serverLine.textContent = `${serverName} · ${location.host}`;
          if (event.category === 'reconnected') addSystem('Reconnected to the server.');
          refreshPeople();
          if (!joined) joinLobby();
        } else if (event.category === 'reconnecting') {
          setPill('connecting', 'Reconnecting…');
          if (event.attempt === 1) addSystem('Connection lost. Trying to reach the server again…');
        } else if (event.category === 'disconnected') {
          setPill('offline', 'Offline');
          people.clear();
          renderPeople();
          addSystem('Disconnected from the server.');
        } else if (event.category === 'error') {
          const code = event.error && event.error.code;
          if (code === 'AUTH_FAILED') {
            setPill('offline', 'Needs passcode');
            addSystem('This server is protected by a passcode. Ask whoever set it up for the code, then reconnect from your game.');
          } else {
            addSystem(`Server error: ${event.error ? event.error.message : 'unknown'}`);
          }
        }
      },
      message(event) {
        if (event.channel !== CHANNEL) return;
        addMessage({
          own: event.from.uuid === uuid,
          fromName: event.from.name || 'Someone',
          text: messageText(event.message),
        });
      },
      presence(event) {
        if (event.channel !== CHANNEL) return;
        const person = { uuid: event.uuid, name: event.name, device: undefined };
        if (event.action === 'join') {
          const isNew = !people.has(event.uuid);
          const previous = people.get(event.uuid);
          people.set(event.uuid, { ...previous, ...person });
          if (event.uuid !== uuid && (isNew || previous.name !== person.name)) {
            if (previous) addSystem(`${displayName(previous)} is now ${displayName(person)}`);
            else addSystem(`${displayName(person)} joined`);
          }
          renderPeople();
        } else {
          const leaving = people.get(event.uuid);
          if (people.delete(event.uuid)) {
            if (event.uuid !== uuid) addSystem(`${displayName(leaving)} left`);
            renderPeople();
          }
        }
      },
    });

    // Subscribing waits for the welcome frame. On every later reconnect the SDK
    // restores the subscription by itself, so the app never has to resubscribe.
    function joinLobby() {
      client
        .subscribe(CHANNEL)
        .then(() => {
          joined = true;
          setComposerEnabled(true);
          refreshPeople();
        })
        .catch((err) => {
          if (err && err.code === 'AUTH_FAILED') return;
          addSystem(`Couldn’t join the lobby: ${err && err.message ? err.message : err}`);
        });
    }
  }

  function guessDevice() {
    const ua = navigator.userAgent || '';
    if (/iPad|Tablet/i.test(ua)) return 'tablet';
    if (/Mobi|Android|iPhone/i.test(ua)) return 'phone';
    return 'browser';
  }

  // ---------------------------------------------------------------- wiring

  function joinWithName() {
    const candidate = els.nameInput.value.trim().slice(0, 24);
    if (!candidate) {
      els.nameInput.focus();
      return;
    }
    name = candidate;
    store.set('hearth.name', name);
    els.joinCard.hidden = true;
    joined = false;
    startClient();
  }

  els.nameBtn.addEventListener('click', joinWithName);
  els.nameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      joinWithName();
    }
  });

  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = els.messageInput.value;
    if (!text.trim()) return;
    els.messageInput.value = '';
    sendMessage(text);
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => sendMessage(chip.dataset.msg));
  });

  // Boot
  if (!hasHearth) {
    setPill('offline', 'SDK missing');
    els.serverLine.textContent = 'Could not load /sdk/hearth.js';
    els.joinCard.hidden = true;
  } else if (!name) {
    els.joinCard.hidden = false;
    setComposerEnabled(false);
    setPill('connecting', 'Not joined');
    els.serverLine.textContent = `Server: ${location.host}`;
    renderPeople();
    setTimeout(() => els.nameInput.focus(), 50);
  } else {
    els.joinCard.hidden = true;
    startClient();
  }
})();
