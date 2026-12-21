// The hero demo: the Roost strip as the Mac app draws it (app/main.swift), on a mock desktop.
// It plays by itself. A visitor who points at it, or taps it, takes over: hover, click, drag, right-click.
// Sizes follow TileMetrics, TileView, TooltipView and FlashView; the fisheye is StripView.placeItems.

const SIZE = 40;
const GAP = Math.round(SIZE * 0.15);
const STEP = SIZE + GAP;
const MAGNIFIED = Math.max(80, SIZE * 1.6);
const RADIUS = Math.max(110, SIZE * 2.75);
const SCALE = MAGNIFIED / SIZE;
const DRAGGED = 1.25;
const MORPH = 350;
const IDLE_RESUME = 3000;

const face = (n) => `/demo/face-${n}.jpg`;
const PEOPLE = {
  tom: { name: 'Tom', photo: face(8) },
  maya: { name: 'Maya', photo: face(2) },
  cody: { name: 'Cody', emoji: '🦀' },
};
const APPS = {
  terminal: { name: 'Terminal', logo: '/logos/terminal.svg' },
  desktop: { name: 'Claude Desktop', logo: '/logos/claude.svg' },
  web: { name: 'claude.ai', logo: '/logos/chrome.svg' },
  t3: { name: 'T3 Code', logo: '/logos/t3code.svg' },
};

// The sessions at the start of each loop. A teammate's session joins later.
const START = () => [
  { id: 'rooster', kind: 'rooster' },
  { id: 'customers', kind: 'topic', name: 'Customers', open: true },
  { id: 'northwind', topic: 'customers', title: 'Northwind pilot', photo: face(1), app: 'web', status: 'quiet', folder: '~/sales', ago: '12m',
    notes: 'Pilot call on Thursday. Draft the follow-up once Sam sends the numbers.', line: 'Waiting for the pilot numbers from Sam.' },
  { id: 'lumen', topic: 'customers', title: 'Lumen onboarding', photo: face(3), app: 'desktop', status: 'working', folder: '~/support', ago: '3m',
    notes: 'Importing 2,400 contacts. 1,850 done.', line: 'Importing contacts: 1,850 of 2,400.' },
  { id: 'harbor', topic: 'customers', title: 'Harbor call prep', photo: face(10), app: 'terminal', status: 'quiet', owner: 'tom', folder: '~/sales', ago: '40m',
    notes: 'Brief for tomorrow\'s call is ready.', line: 'The brief is in harbor/brief.md.' },
  { id: 'release', title: 'Release notes', emoji: '🚀', color: '#3a1d12', app: 'terminal', status: 'working', folder: '~/code/shop', ago: '6m',
    notes: 'Writing the changelog from 14 merged PRs.', line: 'Reading 14 merged pull requests…' },
  { id: 'flaky', title: 'Flaky checkout test', emoji: '🧪', color: '#12283a', app: 't3', model: 'Astra', status: 'working', folder: '~/code/shop', ago: '9m',
    notes: 'Running checkout.spec.ts 50 times to catch the race.', line: 'Run 37 of 50: passed.' },
  { id: 'sso', title: 'SSO for teams', emoji: '🔐', color: '#1c2440', app: 'terminal', status: 'working', owner: 'cody', folder: '~/code/shop', ago: '2h',
    notes: 'Runs overnight on the server.', line: 'Step 4 of 7: the SAML callback.' },
  { id: 'audit', title: 'Audit log', emoji: '🧾', color: '#262019', app: 'desktop', status: 'snoozed', folder: '~/code/shop',
    notes: 'Back on Monday, after the review.', line: 'Snoozed until Monday.' },
  { id: 'plus', kind: 'plus' },
];
const KESTREL = { id: 'kestrel', topic: 'customers', title: 'Kestrel renewal', photo: face(6), app: 'web', status: 'needs-me', owner: 'maya', folder: '~/sales', ago: '1m',
  notes: 'Waiting for you\n- Approve the 12% discount before 17:00', line: 'Can you approve the 12% discount?' };

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const eased = (p) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const el = (tag, cls, html = '') => Object.assign(document.createElement(tag), { className: cls, innerHTML: html });

export function startDemo(screen) {
  screen.innerHTML = '';
  const desk = el('div', 'rs-desk');
  const strip = el('div', 'rs-strip');
  const tip = el('div', 'rs-tip');
  const pointer = el('div', 'rs-pointer', '<svg viewBox="0 0 20 28"><path d="M2 2v20.5l5.2-5 3.3 8 3.4-1.4-3.3-7.8H18z" fill="#000" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>');
  screen.append(desk, strip, tip, pointer);

  let items = [];
  let ghosts = [];
  const windows = new Map();
  let zTop = 1;
  let amount = 0;
  let cursorY = 0;
  let inside = false;
  let hovered = null;
  let drag = null;
  let menu = null;
  let interactive = false;
  let idleTimer = null;

  // --- Tiles ---------------------------------------------------------------------------------

  function tileHTML(item) {
    if (item.kind === 'rooster') return '<img class="rs-logo" src="/favicon.svg" alt="">';
    if (item.kind === 'plus') return '<i class="rs-plus"></i>';
    if (item.kind === 'topic') {
      const previews = members(item).slice(0, 4).map((m) => `<i style="--c:${m.color ?? '#2b2620'}">${m.photo ? `<img src="${m.photo}" alt="">` : m.emoji}</i>`).join('');
      return `<div class="rs-fill rs-folder">${previews}</div>${marks(topicState(item))}`;
    }
    const owner = item.owner ? `<span class="rs-owner">${PEOPLE[item.owner].photo ? `<img src="${PEOPLE[item.owner].photo}" alt="">` : PEOPLE[item.owner].emoji}</span>` : '';
    const app = `<span class="rs-app" style="--logo:url(${APPS[item.app].logo})"></span>`;
    return `<div class="rs-fill" style="--c:${item.color ?? '#2b2620'}">${item.photo ? `<img src="${item.photo}" alt="">` : `<span class="rs-emoji">${item.emoji}</span>`}</div>${app}${marks(item)}${owner}`;
  }

  // The red dot, the red count, the blue dot, the grey wip pill and the spinner, as TileView.drawNotificationDot.
  function marks({ status, waiting = 0, front }) {
    let html = front ? '<span class="rs-front"></span>' : '';
    const counts = waiting > 0 && status !== 'snoozed';
    if (counts) html += `<span class="rs-pill">${waiting}</span>`;
    else if (status === 'needs-me') html += '<span class="rs-dot"></span>';
    if (status === 'working') html += `<span class="rs-spin${counts ? ' low' : ''}"><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/><circle class="arc" cx="5" cy="5" r="3"/></svg></span>`;
    return html;
  }

  const members = (topic) => items.filter((item) => item.topic === topic.id);
  function topicState(topic) {
    const list = members(topic);
    const status = ['needs-me', 'working'].find((s) => list.some((m) => m.status === s)) ?? 'quiet';
    const waiting = list.filter((m) => m.status !== 'snoozed').reduce((sum, m) => sum + (m.waiting ?? 0), 0);
    return { status, waiting, front: !topic.open && list.some((m) => m.front) };
  }
  const visible = () => items.filter((item) => !item.topic || items.find((t) => t.id === item.topic)?.open);

  function paint(item) {
    if (!item.el) {
      item.el = el('div', `rs-tile rs-${item.kind ?? 'face'}`);
      item.el.dataset.id = item.id;
      strip.append(item.el);
    }
    item.el.classList.toggle('snoozed', item.status === 'snoozed');
    item.el.innerHTML = tileHTML(item);
  }
  function repaint() {
    for (const item of items) paint(item);
    if (hovered) showTip(hovered);
  }

  // --- Layout: the fisheye, the morph after a change, and the drag ---------------------------

  function stretched(distance, strength) {
    if (distance >= RADIUS) return distance + (strength * RADIUS) / 2;
    return distance + strength * (distance / 2 + (RADIUS / (2 * Math.PI)) * Math.sin((Math.PI * distance) / RADIUS));
  }

  function targets(list) {
    const strength = (SCALE - 1) * amount;
    return list.map((item, index) => {
      const rest = index * STEP + SIZE / 2;
      const offset = cursorY - rest;
      const distance = Math.abs(offset);
      const center = amount < 0.001 ? rest : cursorY - Math.sign(offset || 1) * stretched(distance, strength);
      const wave = distance < RADIUS ? Math.cos((Math.PI * distance) / (2 * RADIUS)) ** 2 : 0;
      const size = SIZE * (1 + strength * wave);
      return { y: center - size / 2, size };
    });
  }

  // Before a change: remember where each tile stands. After it: every tile moves from there, new ones grow out of their topic or the rooster.
  function change(apply) {
    const before = new Map(visible().map((item) => [item.id, item.shown]));
    const anchorsBefore = new Map(visible().filter((i) => i.kind === 'topic' || i.kind === 'rooster').map((i) => [i.id, i.shown]));
    apply();
    const list = visible();
    const now = performance.now();
    const after = targets(list);
    const tuck = (rect, anchor) => ({ y: anchor.y + anchor.size / 2 - rect.size / 4, size: rect.size / 2 });
    list.forEach((item, index) => {
      paint(item);
      const from = before.get(item.id);
      if (from) item.morph = { from, t0: now };
      else {
        const anchor = anchorsBefore.get(item.topic) ?? anchorsBefore.get('rooster') ?? after[0];
        item.morph = { from: tuck(after[index], anchor), t0: now, appears: true };
      }
    });
    for (const [id, shown] of before) {
      if (list.some((item) => item.id === id)) continue;
      const old = items.find((item) => item.id === id) ?? ghostSource.get(id);
      const node = old?.el ?? strip.querySelector(`[data-id="${id}"]`);
      if (!node) continue;
      if (old) old.el = null;
      const anchorItem = list.find((i) => i.id === old?.topic) ?? list[0];
      const anchor = after[list.indexOf(anchorItem)] ?? after[0];
      ghosts.push({ node, from: shown, to: tuck(shown, anchor), t0: now });
    }
    ghostSource.clear();
  }
  const ghostSource = new Map();

  function remove(item) {
    ghostSource.set(item.id, item);
    change(() => { items = items.filter((other) => other !== item); });
    windows.get(item.id)?.remove();
    windows.delete(item.id);
  }

  function frame(now) {
    const list = visible();
    if (!drag) amount += ((inside ? 1 : 0) - amount) * (reduced ? 1 : 0.3);
    const rest = targets(list);
    let morphing = false;
    list.forEach((item, index) => {
      let rect = rest[index];
      if (drag) {
        const current = item.shown ?? rect;
        if (item === drag.item) {
          const size = current.size + (SIZE * DRAGGED - current.size) * 0.3;
          const center = Math.min(Math.max(drag.y, SIZE / 2 + STEP), SIZE / 2 + (list.length - 2) * STEP);
          rect = { y: center - size / 2, size };
        } else {
          const order = list.filter((other) => other !== drag.item);
          const slotOrder = order.indexOf(item);
          const slot = slotOrder < drag.slot ? slotOrder : slotOrder + 1;
          const center = current.y + current.size / 2;
          const goal = SIZE / 2 + slot * STEP;
          const size = current.size + (SIZE - current.size) * 0.3;
          rect = { y: center + (goal - center) * 0.3 - size / 2, size };
        }
      } else if (item.morph) {
        const p = Math.min(1, (now - item.morph.t0) / (reduced ? 1 : MORPH));
        const e = eased(p);
        const from = item.morph.from;
        rect = { y: from.y + (rect.y - from.y) * e, size: from.size + (rect.size - from.size) * e };
        item.el.style.opacity = item.morph.appears ? e : 1;
        if (p >= 1) item.morph = null;
        else morphing = true;
      }
      item.shown = rect;
      place(item.el, rect);
    });
    ghosts = ghosts.filter((ghost) => {
      const p = Math.min(1, (now - ghost.t0) / (reduced ? 1 : MORPH));
      const e = eased(p);
      place(ghost.node, { y: ghost.from.y + (ghost.to.y - ghost.from.y) * e, size: ghost.from.size + (ghost.to.size - ghost.from.size) * e });
      ghost.node.style.opacity = 1 - e;
      if (p >= 1) ghost.node.remove();
      return p < 1;
    });
    stripes(list, morphing || drag);
    if (hovered && !drag) moveTip(hovered);
    requestAnimationFrame(frame);
  }

  function place(node, rect) {
    node.style.transform = `translate(0px, ${rect.y}px)`;
    node.style.width = node.style.height = `${rect.size}px`;
    node.style.setProperty('--w', `${rect.size}px`);
  }

  // The stripe under the last session of an open topic.
  const stripeEls = new Map();
  function stripes(list, hidden) {
    for (const topic of items.filter((item) => item.kind === 'topic')) {
      let stripe = stripeEls.get(topic.id);
      if (!stripe) { stripe = el('i', 'rs-stripe'); strip.append(stripe); stripeEls.set(topic.id, stripe); }
      const last = [...list].reverse().find((item) => item.topic === topic.id);
      if (!topic.open || !last || hidden) { stripe.style.opacity = 0; continue; }
      const next = list[list.indexOf(last) + 1];
      const bottom = last.shown.y + last.shown.size;
      const y = next ? (bottom + next.shown.y) / 2 : bottom + GAP / 2;
      Object.assign(stripe.style, { opacity: 1, transform: `translate(4px, ${y - 1}px)`, width: `${Math.max(last.shown.size - 8, 0)}px` });
    }
  }

  // --- The label beside a hovered tile (TooltipView) ------------------------------------------

  function detail(item) {
    if (item.kind === 'topic') {
      const list = members(item);
      const parts = [`${list.length} session${list.length === 1 ? '' : 's'}`];
      const needing = list.filter((m) => m.status === 'needs-me').length;
      const working = list.filter((m) => m.status === 'working').length;
      if (needing) parts.push(`${needing} need${needing === 1 ? 's' : ''} you`);
      if (working) parts.push(`${working} working`);
      parts.push(item.open ? 'click to collapse' : 'click to expand');
      return parts.join(' · ');
    }
    const status = { 'needs-me': 'Needs me', working: 'Working', snoozed: 'Snoozed until Mon 09:00', quiet: 'Quiet' }[item.status];
    return [
      item.owner && `${PEOPLE[item.owner].name}'s session`,
      item.status === 'snoozed' ? status : `${status}${item.ago && item.ago !== 'now' ? ` for ${item.ago}` : ''}`,
      item.model ? `${APPS[item.app].name} · ${item.model}` : APPS[item.app].name,
      item.folder,
    ].filter(Boolean).join(' · ');
  }

  function showTip(item) {
    hovered = item;
    if (item.kind === 'rooster' || item.kind === 'plus') {
      tip.innerHTML = `<b>${item.kind === 'rooster' ? 'Roost' : 'New Session'}</b>`;
    } else {
      const title = item.kind === 'topic' ? item.name : item.title;
      const notes = item.notes ? `<hr><p>${item.notes.replace(/\n/g, '<br>')}</p>` : '';
      tip.innerHTML = `<b>${title}</b><small>${detail(item)}</small>${notes}`;
    }
    tip.classList.add('on');
    moveTip(item);
  }
  function hideTip() { hovered = null; tip.classList.remove('on'); }
  function moveTip(item) {
    if (!item.shown) return;
    const box = screen.getBoundingClientRect();
    const stripTop = strip.offsetTop;
    const mid = stripTop + item.shown.y + item.shown.size / 2;
    const left = strip.offsetLeft + item.shown.size + 8;
    tip.style.maxWidth = `${Math.min(320, box.width - left - 12)}px`;
    const height = tip.offsetHeight;
    const top = Math.min(Math.max(mid - height / 2, 8), box.height - height - 8);
    tip.style.transform = `translate(${left}px, ${top}px)`;
    tip.style.setProperty('--arrow', `${Math.min(Math.max(mid - top, 12), height - 12)}px`);
  }

  // --- Windows on the desk ---------------------------------------------------------------------

  function windowFor(item) {
    if (windows.has(item.id)) return windows.get(item.id);
    const index = items.filter((i) => !i.kind).indexOf(item);
    const remote = item.owner && item.owner !== 'cody';
    const kind = remote ? 'watch' : item.app;
    const win = el('div', `rs-win rs-${kind}`);
    const titles = {
      terminal: () => `${item.title} — claude`,
      desktop: () => 'Claude',
      web: () => `${item.title} - Claude`,
      t3: () => `T3 Code — ${item.title}`,
      watch: () => `${PEOPLE[item.owner].name}'s session - Roost`,
    };
    const title = titles[kind]();
    const url = kind === 'web' ? `claude.ai/chat/${item.id}` : kind === 'watch' ? 'roostmac.com/watch' : '';
    win.innerHTML = `<div class="rs-bar"><i></i><i></i><i></i>${url ? `<span class="rs-url">${url}</span>` : `<span>${title}</span>`}${kind === 't3' ? `<em>${item.model}</em>` : ''}</div>
      <div class="rs-body"><p class="rs-you">${item.title.toLowerCase()}</p><p class="rs-line"></p></div>`;
    win.style.left = `${66 + (index % 4) * 16}px`;
    win.style.top = `${16 + index * 24}px`;
    desk.append(win);
    windows.set(item.id, win);
    return win;
  }
  function refreshWindow(item) {
    const win = windowFor(item);
    win.querySelector('.rs-line').textContent = item.line;
    win.classList.toggle('hidden', item.status === 'snoozed');
  }

  // The window comes to the front and flashes, as FlashView: 0.35 s, then a 0.9 s fade.
  function bringForward(item) {
    if (item.kind) return;
    if (item.status === 'snoozed') item.status = item.wasStatus ?? 'quiet';
    const win = windowFor(item);
    refreshWindow(item);
    win.style.zIndex = ++zTop;
    win.classList.remove('flash');
    void win.offsetWidth;
    win.classList.add('flash');
    for (const other of items) other.front = other === item;
    if (item.status === 'needs-me') { item.status = 'quiet'; item.waiting = 0; }
    repaint();
  }

  // --- The right-click menu --------------------------------------------------------------------

  function menuFor(item) {
    if (item.owner && item.owner !== 'cody') {
      return [
        ['Watch', () => bringForward(item)],
        ['Take Over', () => { item.owner = null; item.notes = 'Taken over: it runs on your Mac now.'; windows.get(item.id)?.remove(); windows.delete(item.id); bringForward(item); }],
        ['Suggest a Prompt…', () => { item.notes = 'You suggested: "Send it today."'; repaint(); }],
        '-',
        ['Hide', () => remove(item)],
      ];
    }
    const snooze = () => { item.wasStatus = item.status; item.status = 'snoozed'; item.front = false; refreshWindow(item); repaint(); };
    return [
      ['Quit', () => remove(item)],
      ['Snooze', snooze],
      ['Snooze For', [['1 Hour', snooze], ['3 Hours', snooze], ['Tomorrow', snooze], ['Until the Weekend', snooze]]],
      '-',
      ['Open', () => bringForward(item)],
      '-',
      ...(item.status === 'needs-me' ? [['Mark as Seen', () => { item.status = 'quiet'; item.waiting = 0; repaint(); }]] : []),
      ['Continue On', [
        ['Team account (DPA)', () => continueOn(item, 'your Team account', 'terminal')],
        ['Personal account', () => continueOn(item, 'your Personal account', 'terminal')],
        '-',
        ['Astra in T3 Code', () => continueOn(item, 'Astra', 't3', 'Astra')],
        ['Neon in T3 Code', () => continueOn(item, 'Neon', 't3', 'Neon')],
      ]],
      ['Hand To', [['Tom', () => handTo(item, 'tom')], ['Maya', () => handTo(item, 'maya')], ['Cody', () => handTo(item, 'cody')]]],
      ['Move to Topic', item.topic
        ? [['Remove from Topic', () => change(() => { item.topic = null; moveAfterTopics(item); })]]
        : [['Customers', () => change(() => { item.topic = 'customers'; moveIntoTopic(item); })]]],
    ];
  }

  function continueOn(item, where, app, model) {
    windows.get(item.id)?.remove();
    windows.delete(item.id);
    Object.assign(item, { app, model, status: 'working', ago: 'now', notes: `Continues on ${where}, from its handoff brief.`, line: 'Read the handoff brief. Picking up at the next step.' });
    bringForward(item);
  }
  function handTo(item, who) {
    item.notes = `Handed to ${PEOPLE[who].name}, with its brief.`;
    item.owner = who;
    item.front = false;
    repaint();
  }
  function moveIntoTopic(item) {
    items = items.filter((other) => other !== item);
    const last = items.map((other) => other.topic).lastIndexOf('customers');
    items.splice(last + 1, 0, item);
  }
  function moveAfterTopics(item) {
    items = items.filter((other) => other !== item);
    const last = items.map((other) => other.topic).lastIndexOf('customers');
    items.splice(last + 1, 0, item);
  }

  function openMenu(entries, x, y, parent) {
    if (!parent) closeMenu();
    const box = el('div', 'rs-menu');
    for (const entry of entries) {
      if (entry === '-') { box.append(el('hr', '')); continue; }
      const [label, action] = entry;
      const row = el('div', 'rs-mi', `<span>${label}</span>${Array.isArray(action) ? '<i>›</i>' : ''}`);
      row.dataset.label = label;
      row.addEventListener('pointerenter', () => {
        box.querySelectorAll('.rs-mi.on').forEach((other) => other.classList.remove('on'));
        row.classList.add('on');
        closeSub(box);
        if (Array.isArray(action)) {
          const r = row.getBoundingClientRect();
          const s = screen.getBoundingClientRect();
          box.sub = openMenu(action, r.right - s.left - 4, r.top - s.top - 5, box);
        }
      });
      if (!Array.isArray(action)) row.addEventListener('click', (event) => { event.stopPropagation(); closeMenu(); action(); });
      box.append(row);
    }
    screen.append(box);
    const s = screen.getBoundingClientRect();
    const left = x + box.offsetWidth > s.width - 6 && parent ? parent.offsetLeft - box.offsetWidth + 4 : Math.min(x, s.width - box.offsetWidth - 6);
    box.style.left = `${Math.max(6, left)}px`;
    box.style.top = `${Math.max(6, Math.min(y, s.height - box.offsetHeight - 6))}px`;
    if (!parent) menu = box;
    return box;
  }
  function closeSub(box) { if (box.sub) { closeSub(box.sub); box.sub.remove(); box.sub = null; } }
  function closeMenu() { if (menu) { closeSub(menu); menu.remove(); menu = null; } }

  function plusMenu(x, y) {
    const start = (app) => () => {
      const item = { id: `new-${Date.now()}`, title: 'New session', emoji: '🐣', color: '#2a2a1a', app, model: app === 't3' ? 'Neon' : undefined, status: 'working', folder: '~/code/shop', ago: 'now',
        notes: 'Started from the + tile.', line: 'Ready. What should I work on?' };
      change(() => items.splice(items.length - 1, 0, item));
      bringForward(item);
    };
    openMenu([['Terminal', start('terminal')], ['Claude Desktop', start('desktop')], ['claude.ai', start('web')], ['T3 Code', start('t3')]], x, y);
  }

  // --- Pointer input ---------------------------------------------------------------------------

  const local = (event) => {
    const box = strip.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const tileAt = (y) => {
    const list = visible();
    return list.find((item) => item.shown && y >= item.shown.y - GAP / 2 && y <= item.shown.y + item.shown.size + GAP / 2);
  };
  function track(x, y) {
    const list = visible();
    const height = list.length * STEP;
    inside = x >= -2 && x <= MAGNIFIED + 4 && y >= -14 && y <= height + 14;
    if (inside) cursorY = y;
    const item = inside ? tileAt(y) : null;
    if (item && !menu) showTip(item); else if (!item) hideTip();
    return item;
  }

  function takeOver() {
    clearTimeout(idleTimer);
    if (interactive) return;
    interactive = true;
    pointer.classList.remove('on');
    closeMenu();
  }
  function letGo() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      interactive = false;
      inside = false;
      hideTip();
      closeMenu();
      wake?.();
    }, IDLE_RESUME);
  }

  screen.addEventListener('pointerenter', takeOver);
  screen.addEventListener('pointerdown', takeOver);
  screen.addEventListener('pointerleave', (event) => {
    if (drag) return;
    inside = false;
    hideTip();
    letGo(event);
  });
  screen.addEventListener('pointermove', (event) => {
    if (!interactive) return;
    const { x, y } = local(event);
    if (drag) {
      if (!drag.moving && Math.abs(y - drag.start) < 4) return;
      drag.moving = true;
      drag.y = y;
      hideTip();
      const list = visible();
      const first = 1;
      const last = list.length - 2;
      drag.slot = Math.min(Math.max(Math.round((y - SIZE / 2) / STEP), first), last);
      return;
    }
    track(x, y);
  });
  strip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    takeOver();
    const { x, y } = local(event);
    const item = track(x, y);
    if (!item) return;
    event.preventDefault();
    strip.setPointerCapture(event.pointerId);
    drag = { item, start: y, y, moving: false, slot: visible().indexOf(item), reorders: !item.kind, pressed: performance.now() };
    if (!drag.reorders) drag.fixed = true;
  });
  strip.addEventListener('pointerup', (event) => {
    if (!drag) return;
    const { item, moving, fixed } = drag;
    const slot = drag.slot;
    const longPress = event.pointerType === 'touch' && !moving && performance.now() - drag.pressed > 500;
    drag = null;
    if (longPress && !item.kind) {
      const { y } = local(event);
      return openMenu(menuFor(item), strip.offsetLeft + (item.shown?.size ?? SIZE) + 8, strip.offsetTop + y);
    }
    if (moving && !fixed) return drop(item, slot);
    click(item, event);
  });
  strip.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    takeOver();
    const { x, y } = local(event);
    const item = track(x, y);
    if (!item || item.kind) return;
    closeMenu();
    hideTip();
    const s = screen.getBoundingClientRect();
    openMenu(menuFor(item), event.clientX - s.left + 2, event.clientY - s.top + 2);
  });
  screen.addEventListener('pointerdown', (event) => { if (menu && !event.target.closest('.rs-menu')) closeMenu(); });
  screen.addEventListener('contextmenu', (event) => event.preventDefault());

  function click(item) {
    if (item.kind === 'topic') return change(() => { item.open = !item.open; });
    if (item.kind === 'plus') return plusMenu(strip.offsetLeft + (item.shown?.size ?? SIZE) + 8, strip.offsetTop + item.shown.y);
    if (item.kind === 'rooster') return;
    bringForward(item);
  }

  // A dropped session joins a topic when it lands right under the topic tile or between two of its sessions.
  function drop(item, slot) {
    change(() => {
      const list = visible();
      const others = list.filter((other) => other !== item);
      const above = others[slot - 1];
      const below = others[slot];
      if (above?.kind === 'topic') item.topic = above.id;
      else if (above?.topic && below?.topic === above.topic) item.topic = above.topic;
      else item.topic = null;
      items = items.filter((other) => other !== item);
      const at = below ? items.indexOf(below) : items.length - 1;
      items.splice(at, 0, item);
    });
  }

  // --- Autoplay --------------------------------------------------------------------------------

  let wake = null;
  const gate = () => (interactive ? new Promise((resolve) => { wake = () => { wake = null; resolve(); }; }) : Promise.resolve());
  const pause = async (ms) => { await sleep(ms); await gate(); };
  const pos = { x: 420, y: 470 };
  function moveTo(x, y, ms = 700) {
    pointer.classList.add('on');
    const from = { ...pos };
    const t0 = performance.now();
    return new Promise((resolve) => {
      const tick = (now) => {
        if (interactive) return resolve();
        const e = eased(Math.min(1, (now - t0) / ms));
        pos.x = from.x + (x - from.x) * e;
        pos.y = from.y + (y - from.y) * e;
        pointer.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
        track(pos.x - strip.offsetLeft, pos.y - strip.offsetTop);
        if (e < 1) requestAnimationFrame(tick); else resolve();
      };
      requestAnimationFrame(tick);
    });
  }
  // Where a tile rests; a tile the visitor removed sends the pointer to the desk instead.
  const at = (id) => {
    const index = visible().findIndex((i) => i.id === id);
    if (index < 0) return { x: 330, y: 300, item: null };
    return { x: strip.offsetLeft + SIZE * 0.55, y: strip.offsetTop + index * STEP + SIZE / 2, item: visible()[index] };
  };
  async function pressOn(id) {
    pointer.classList.add('press');
    await sleep(140);
    pointer.classList.remove('press');
    const item = visible().find((i) => i.id === id);
    if (item && !interactive) click(item);
  }
  function set(id, patch) {
    const item = items.find((i) => i.id === id);
    if (!item) return;
    Object.assign(item, patch);
    if (windows.has(id)) refreshWindow(item);
    repaint();
  }
  async function pick(label) {
    const row = [...screen.querySelectorAll('.rs-menu .rs-mi')].find((r) => r.dataset.label === label);
    if (!row) return null;
    const s = screen.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    await moveTo(r.left - s.left + 30, r.top - s.top + r.height / 2, 380);
    row.dispatchEvent(new PointerEvent('pointerenter'));
    return row;
  }

  function reset() {
    for (const item of items) item.el?.remove();
    for (const stripe of stripeEls.values()) stripe.remove();
    stripeEls.clear();
    for (const win of windows.values()) win.remove();
    windows.clear();
    items = START();
    for (const item of items.filter((i) => !i.kind && i.status !== 'snoozed')) refreshWindow(item);
  }

  async function play() {
    for (;;) {
      await gate();
      // The tiles grow out of the rooster, one after another.
      const all = START();
      for (const item of items) item.el?.remove();
      for (const stripe of stripeEls.values()) stripe.remove();
      stripeEls.clear();
      for (const win of windows.values()) win.remove();
      windows.clear();
      items = [all[0], all[all.length - 1]];
      items.forEach(paint);
      desk.classList.remove('fade');
      for (const item of all.slice(1, -1)) {
        change(() => items.splice(items.length - 1, 0, item));
        if (!item.kind && item.status !== 'snoozed') refreshWindow(item);
        await pause(120);
      }
      bringForward(items.find((i) => i.id === 'release'));
      await pause(900);

      // Point at the strip: it grows like the Dock, and the label shows each session's notes.
      let p = at('lumen'); await moveTo(p.x, p.y, 900); await pause(900);
      p = at('release'); await moveTo(p.x, p.y, 700); await pause(800);
      p = at('flaky'); await moveTo(p.x, p.y, 400); await pause(900);
      await moveTo(330, 300, 700); await pause(600);

      // An agent finishes and waits for you: a red dot, and new notes.
      set('flaky', { status: 'needs-me', ago: 'now', notes: 'Waiting for you\n- Found the race in checkout.spec.ts. Merge the fix?', line: 'Found the race. Merge fix/checkout-race?' });
      await pause(1100);
      set('northwind', { status: 'needs-me', waiting: 2, ago: 'now', notes: 'Waiting for you\n- Approve the reply to Northwind\n- Pick a date for the pilot call', line: 'Two things wait for you: the reply and a date.' });
      await pause(1000);

      // A teammate shares a session that waits on you.
      change(() => items.splice(items.findIndex((i) => i.id === 'harbor') + 1, 0, { ...KESTREL }));
      await pause(1300);

      // One click brings its window forward, and the dot is gone.
      p = at('flaky'); await moveTo(p.x, p.y, 800); await pause(900); await pressOn('flaky'); await pause(1300);
      set('flaky', { status: 'working', ago: 'now', notes: 'Merging fix/checkout-race. Running the suite once more.', line: 'Merging fix/checkout-race…' });
      p = at('northwind'); await moveTo(p.x, p.y, 800); await pause(800); await pressOn('northwind'); await pause(1300);
      p = at('kestrel'); await moveTo(p.x, p.y, 500); await pause(1200); await pressOn('kestrel'); await pause(1200);

      // Right-click: Continue On another model, from the handoff brief.
      p = at('release'); await moveTo(p.x, p.y, 800); await pause(500);
      if (!interactive && p.item) {
        hideTip();
        openMenu(menuFor(p.item), p.x + 4, p.y + 4);
        await pause(700);
        await pick('Continue On'); await pause(700);
        const row = await pick('Astra in T3 Code'); await pause(600);
        if (row && !interactive) { pointer.classList.add('press'); await sleep(140); pointer.classList.remove('press'); row.click(); }
      }
      await pause(1500);
      await moveTo(380, 420, 900); await pause(2600);

      // Fold the strip into the rooster, and start again.
      inside = false; hideTip();
      change(() => { items = [items[0], items[items.length - 1]]; });
      desk.classList.add('fade');
      await pause(900);
    }
  }

  reset();
  items.forEach(paint);
  requestAnimationFrame(frame);
  if (reduced) {
    // No autoplay: the strip as it would stand, ready to use.
    set('flaky', { status: 'needs-me', notes: 'Waiting for you\n- Found the race in checkout.spec.ts. Merge the fix?', line: 'Found the race. Merge fix/checkout-race?' });
    items.splice(items.findIndex((i) => i.id === 'harbor') + 1, 0, { ...KESTREL });
    items.forEach(paint);
    bringForward(items.find((i) => i.id === 'release'));
    interactive = true;
  } else {
    play();
  }
}
