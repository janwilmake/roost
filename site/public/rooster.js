// The Roost logo as pixel art: one letter per pixel, the top row first. The Mac app draws the same rows (app/main.swift).
export const ROOSTER = [
  '......RR.R....',
  '.....RRRRR....',
  '.....BBBBB....',
  '....BBBEBBYY..',
  '....BBBBBBYYY.',
  '....BBBBBW....',
  '.D..BBBBBW....',
  'DDD.BBBBBB....',
  'DDDBBBBBBBB...',
  '.DDBBBDDBBBB..',
  '..BBBBBDDBBB..',
  '...BBBBBBBB...',
  '.....O..O.....',
  '....OO.OO.....',
];
// A chick is one Claude Code session.
export const CHICK = ['..QQQQ..', '.QQQQQQ.', '.QEQQEQ.', 'QQQOOQQQ', 'QQQQQQQQ', '.QQQQQQ.', '..O..O..'];
export const COLORS = { R: '#e5483b', W: '#e5483b', B: '#cc542b', D: '#99381c', E: '#1a120d', Y: '#f2b134', O: '#e8873a', Q: '#ffd84a' };

export function sprite(rows, x, y, cls = '', colors = COLORS) {
  let rects = '';
  rows.forEach((row, j) => [...row].forEach((ch, i) => {
    if (ch !== '.') rects += `<rect x="${x + i}" y="${y + j}" width="1" height="1" fill="${colors[ch]}"${ch === 'E' ? ' class="blink"' : ''}/>`;
  }));
  return `<g class="${cls}">${rects}</g>`;
}

function fence(x, y, width) {
  let rects = `<rect x="${x}" y="${y + 1}" width="${width}" height="1" fill="#5a4636"/><rect x="${x}" y="${y + 3}" width="${width}" height="1" fill="#5a4636"/>`;
  for (let i = 0; i < width; i += 3) rects += `<rect x="${x + i}" y="${y}" width="1" height="5" fill="#5a4636"/>`;
  return rects;
}

/** The rooster with its chicks behind a fence; it crows now and then. */
export function coop(chicks = 3, { intro = false } = {}) {
  const width = 18 + chicks * 9 + 2;
  const bubble = '<g class="crow"><rect x="13" y="0" width="9" height="4" fill="#fff5e0"/><rect x="14" y="4" width="1" height="1" fill="#fff5e0"/><rect x="14" y="1" width="1" height="2" fill="#1a120d"/><rect x="16" y="1" width="1" height="2" fill="#1a120d"/><rect x="18" y="1" width="1" height="2" fill="#1a120d"/><rect x="20" y="1" width="1" height="2" fill="#1a120d"/></g>';
  // In the opening, the rooster walks in and each chick pops up behind the fence in turn.
  const kids = Array.from({ length: chicks }, (_, n) => `<g class="${intro ? 'enter' : ''}" style="animation-delay:${0.8 + n * 0.3}s">${sprite(CHICK, 18 + n * 9, 14, `hop h${n % 3}`)}</g>`).join('');
  return `<svg class="coop${intro ? ' opening' : ''}" viewBox="0 0 ${width} 26" shape-rendering="crispEdges" role="img" aria-label="The Roost rooster with its chicks">${bubble}<g class="${intro ? 'walk' : ''}">${sprite(ROOSTER, 2, 5, 'bob')}</g>${kids}${fence(16, 19, width - 17)}</svg>`;
}
