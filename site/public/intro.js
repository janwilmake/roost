// The opening of the landing page, as pixel art at 12 frames a second. The chicks are sessions, wandering about; two
// need you. The rooster struts in and crows, and they line up behind a fence, the ones that need you first.
import { CHICK, COLORS, ROOSTER } from '/rooster.js';

const FRAME = 83;
const W = 100;
const H = 36;
const GROUND = 31;
const FENCE_X = 21;
const SLOT = 10;

const STEP = [...ROOSTER.slice(0, 12), '......O.O.....', '.....OO.OO....'];
const CROW = [...ROOSTER.slice(0, 3), '....BBBEBBYYY.', '....BBBBBB....', '....BBBBBWYY..', ...ROOSTER.slice(6)];
const SQUASH = ['..QQQQ..', '.QEQQEQ.', 'QQQOOQQQ', 'QQQQQQQQ', '.QQQQQQ.', '..O..O..'];

function pixels(rows, dx = 0, dy = 0) {
  let out = '';
  rows.forEach((row, j) => [...row].forEach((ch, i) => {
    if (ch !== '.') out += `<rect x="${i + dx}" y="${j + dy}" width="1" height="1" fill="${COLORS[ch]}"/>`;
  }));
  return out;
}

// A red badge with a white "!" for a chick that needs you; a gray "z" for one that sleeps.
const NEED = '<rect x="2" y="-7" width="4" height="6" fill="#ff453a"/><rect x="3.5" y="-6" width="1" height="2.5" fill="#fff"/><rect x="3.5" y="-2.8" width="1" height="1" fill="#fff"/>';
const SLEEP = '<text x="5" y="-2" font-family="\'Press Start 2P\', monospace" font-size="3.4" fill="rgba(255,245,224,0.6)">z</text>';

function random(seed) {
  return () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
}

export function playIntro(host, { onSettled }) {
  const rand = random(7);
  const marks = ['', 'need', '', 'sleep', 'need', '', ''];
  const chicks = marks.map((mark, n) => ({
    mark,
    x: 24 + n * 10 + Math.floor(rand() * 5),
    y: GROUND - 7 - Math.floor(rand() * 5),
    born: n * 2 + Math.floor(rand() * 2),
    goal: null,
    hop: 0,
    squash: 0,
  }));
  // The ones that need you first, as on the strip.
  const order = [...chicks].sort((a, b) => (b.mark === 'need') - (a.mark === 'need'));
  order.forEach((chick, n) => (chick.slot = { x: FENCE_X + 2 + n * SLOT, y: GROUND - 10 }));
  const planks = Math.floor((W - FENCE_X - 1) / 3) + 1;

  host.innerHTML = `<svg class="coop opening" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges" role="img" aria-label="The Roost rooster crows, and its chicks line up behind a fence">
    <g class="shadows"></g><g class="rooster"></g><g class="chicks"></g>
    <g class="fence"><rect class="rail" x="${FENCE_X}" y="${GROUND - 5}" width="0" height="1" fill="#5a4636"/><rect class="rail" x="${FENCE_X}" y="${GROUND - 3}" width="0" height="1" fill="#5a4636"/>${Array.from({ length: planks }, (_, i) => `<rect class="plank" x="${FENCE_X + i * 3}" y="${GROUND - 6}" width="1" height="6" fill="#5a4636" visibility="hidden"/>`).join('')}</g>
    <g class="bubble" visibility="hidden"><rect x="17" y="1" width="52" height="9" fill="#fff5e0"/><rect x="16" y="2" width="54" height="7" fill="#fff5e0"/><rect x="18" y="10" width="2" height="1" fill="#fff5e0"/><rect x="17" y="11" width="1" height="1" fill="#fff5e0"/><text x="43" y="7.6" text-anchor="middle" font-family="'Press Start 2P', monospace" font-size="2.55" fill="#1a120d">COCK-A-DOODLE-DOO!</text></g>
  </svg>`;
  const svg = host.firstElementChild;
  const [shadows, rooster, flock, fence, bubble] = ['.shadows', '.rooster', '.chicks', '.fence', '.bubble'].map((selector) => svg.querySelector(selector));
  const rails = [...fence.querySelectorAll('.rail')];
  const plankEls = [...fence.querySelectorAll('.plank')];

  let frame = 0;
  let settledAt = null;
  const T = { walkIn: 4, crow: 17, crowEnd: 26, sort: 24, fence: 27 };
  const roost = { x: -34 };

  function drawChicks() {
    let body = '';
    let shade = '';
    for (const chick of [...chicks].sort((a, b) => a.y - b.y)) {
      if (frame < chick.born) continue;
      const lift = [0, 2, 3, 2, 0][chick.hop] ?? 0;
      const sprite = chick.squash ? SQUASH : CHICK;
      const top = chick.y - lift + (chick.squash ? 1 : 0);
      const mark = chick.mark === 'need' ? NEED : chick.mark === 'sleep' && frame < T.crow ? SLEEP : '';
      body += `<g transform="translate(${chick.x} ${top})">${pixels(sprite)}${mark && (chick.mark !== 'need' || frame % 8 < 6) ? mark : ''}</g>`;
      shade += `<rect x="${chick.x + 1}" y="${chick.y + 7}" width="6" height="1" fill="rgba(0,0,0,0.35)"/>`;
    }
    flock.innerHTML = body;
    return shade;
  }

  function step() {
    // The rooster walks in, crows, then stands and bobs.
    if (frame >= T.walkIn && roost.x < 3) roost.x = Math.min(3, roost.x + 3);
    const walking = frame >= T.walkIn && roost.x < 3;
    const crowing = frame >= T.crow && frame < T.crowEnd;
    const sprite = crowing ? CROW : walking && frame % 2 ? STEP : ROOSTER;
    const bob = !walking && !crowing && frame % 10 < 5 ? 1 : 0;
    rooster.innerHTML = `<g transform="translate(${roost.x} ${GROUND - 14 + bob - (crowing && frame < T.crow + 2 ? 1 : 0)})">${pixels(sprite)}</g>`;
    bubble.setAttribute('visibility', crowing ? 'visible' : 'hidden');
    if (frame === T.crow) svg.classList.add('shake');

    for (const chick of chicks) {
      if (frame < chick.born) continue;
      if (frame === chick.born) chick.hop = 1;
      chick.squash = Math.max(0, chick.squash - 1);
      if (chick.hop) {
        chick.hop = (chick.hop + 1) % 5;
        if (!chick.hop) chick.squash = 1;
      }
      if (frame === T.crow + 1) chick.hop = 1;
      const target = frame >= T.sort ? chick.slot : chick.goal;
      if (frame >= T.sort || frame < T.crow) {
        if (!target || (chick.x === target.x && chick.y === target.y)) {
          if (frame < T.crow && rand() < 0.3) {
            const goal = { x: Math.max(22, Math.min(90, chick.x + Math.floor(rand() * 13) - 6)), y: GROUND - 7 - Math.floor(rand() * 5) };
            // A chick keeps its own patch of ground while it wanders.
            if (chicks.every((other) => other === chick || Math.abs(other.x - goal.x) > 8)) chick.goal = goal;
          }
          continue;
        }
        if (!chick.hop && (frame >= T.sort || rand() < 0.5)) chick.hop = 1;
        if (chick.hop) {
          const speed = frame >= T.sort ? 4 : 1;
          chick.x += Math.sign(target.x - chick.x) * Math.min(speed, Math.abs(target.x - chick.x));
          chick.y += Math.sign(target.y - chick.y) * Math.min(1, Math.abs(target.y - chick.y));
        }
      }
    }
    shadows.innerHTML = drawChicks() + `<rect x="${roost.x + 3}" y="${GROUND}" width="8" height="1" fill="rgba(0,0,0,0.35)"/>`;

    // The fence builds plank by plank, two a frame, once the chicks head for their places.
    const shown = frame >= T.fence ? Math.min(plankEls.length, (frame - T.fence + 1) * 2) : 0;
    plankEls.forEach((plank, i) => plank.setAttribute('visibility', i < shown ? 'visible' : 'hidden'));
    rails.forEach((rail) => rail.setAttribute('width', String(Math.min(W - FENCE_X, shown * 3))));

    const lined = chicks.every((chick) => chick.x === chick.slot.x && chick.y === chick.slot.y);
    if (settledAt === null && lined && shown === plankEls.length) {
      settledAt = frame;
      setTimeout(onSettled, 450);
    }
    // Once settled, a chick now and then hops in place.
    if (settledAt !== null && frame % 6 === 0) {
      const chick = chicks[Math.floor(rand() * chicks.length)];
      if (!chick.hop) chick.hop = 1;
    }
    frame += 1;
  }

  let last = 0;
  function loop(now) {
    if (!svg.isConnected) return;
    if (now - last >= FRAME) {
      last = now;
      step();
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  return {
    /** Jumps to the end: everyone in place behind the fence. */
    skip() {
      roost.x = 3;
      for (const chick of chicks) Object.assign(chick, { x: chick.slot.x, y: chick.slot.y, born: 0, hop: 0 });
      frame = Math.max(frame, T.fence + plankEls.length);
    },
  };
}
