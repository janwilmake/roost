// Renders video.html frame by frame and mixes the voice, the score and the sound effects into one MP4.
//   node render.mjs                 the whole film, to OUT (default ~/Desktop/roost-launch.mp4)
//   node render.mjs --stills 1,8,20 PNGs of those seconds in out/, to check the look quickly
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';

const FFMPEG = process.env.FFMPEG ?? '/Users/admin/.local/bin/ffmpeg';
const FPS = 30;
const here = new URL('.', import.meta.url).pathname;
const root = normalize(join(here, '../../..'));
const OUT = process.env.OUT ?? join(homedir(), 'Desktop/roost-launch.mp4');
mkdirSync(join(here, 'out'), { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
  if (!path.startsWith(root) || !existsSync(path) || statSync(path).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
  createReadStream(path).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/docs/launch/video/video.html`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
page.on('pageerror', (error) => console.error('page error:', error.message));
await page.goto(url);
await page.waitForFunction(() => window.ready && window.setup);
await page.evaluate(() => window.ready);
const timing = JSON.parse(readFileSync(join(here, 'voice/timing.json'), 'utf8'));
const timeline = await page.evaluate((t) => window.setup(t), timing);
console.log(`duration ${timeline.duration.toFixed(2)} s, voice: ${timing.source}`);
const stage = await page.$('#stage');

const run = (args, input) => new Promise((resolve, reject) => {
  const child = spawn(FFMPEG, args, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'inherit'] });
  child.on('exit', (code) => (code ? reject(new Error(`ffmpeg exited ${code}`)) : resolve()));
  if (input) input(child.stdin);
});

const stillsAt = process.argv.indexOf('--stills');
if (stillsAt > 0) {
  for (const second of process.argv[stillsAt + 1].split(',').map(Number)) {
    await page.evaluate((t) => window.seek(t), second);
    await stage.screenshot({ path: join(here, `out/still-${String(second).padStart(5, '0')}.png`) });
  }
  console.log('stills written to out/; scene starts:', [0, ...timeline.cuts].map((c) => c.toFixed(2)).join(' '));
} else {
  const frames = Math.ceil(timeline.duration * FPS);
  const video = join(here, 'out/video.mp4');
  if (!process.argv.includes('--mix-only')) await run(['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-', '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-pix_fmt', 'yuv420p', '-r', String(FPS), video], async (stdin) => {
    for (let frame = 0; frame < frames; frame++) {
      await page.evaluate((t) => window.seek(t), frame / FPS);
      const png = await stage.screenshot({ type: 'png' });
      if (!stdin.write(png)) await new Promise((done) => stdin.once('drain', done));
      if (frame % 150 === 0) console.log(`frame ${frame}/${frames}`);
    }
    stdin.end();
  });

  // The sound: the voice lines at their times; the score, lower at night and under the voice; the effects at their cues.
  const d = timeline.duration.toFixed(3);
  const stereo = 'aformat=sample_rates=48000:channel_layouts=stereo';
  const files = [...timeline.lines.map((line) => line.file), timeline.music.file, ...timeline.sfx.map((s) => s.file)];
  const inputs = files.flatMap((file) => ['-i', join(here, file)]);
  const n = timeline.lines.length, m = n + 1;
  const voice = timeline.lines.map((line, i) => `[${i + 1}:a]${stereo},adelay=${Math.round(line.at * 1000)}:all=1,apad[v${i}]`).join(';');
  const voiceBus = `${timeline.lines.map((_, i) => `[v${i}]`).join('')}amix=inputs=${n}:normalize=0,asplit=2[vox][key]`;
  const music = `[${m}:a]${stereo},volume='${timeline.music.gain}':eval=frame,apad[mus0];[mus0][key]sidechaincompress=threshold=0.025:ratio=5:attack=15:release=450[mus]`;
  const effects = timeline.sfx.map((s, i) => `[${m + 1 + i}:a]${stereo},volume=${s.gain},adelay=${Math.round(s.at * 1000)}:all=1,apad[s${i}]`).join(';');
  const labels = `[vox][mus]${timeline.sfx.map((_, i) => `[s${i}]`).join('')}`;
  const filter = `${voice};${voiceBus};${music};${effects};${labels}amix=inputs=${2 + timeline.sfx.length}:normalize=0,atrim=0:${d},afade=t=out:st=${(timeline.duration - 1.2).toFixed(2)}:d=1.2[a]`;
  const mix = join(here, 'out/mix.wav');
  await run(['-y', '-loglevel', 'error', '-i', video, ...inputs, '-filter_complex', filter, '-map', '[a]', '-c:a', 'pcm_s24le', '-ar', '48000', mix]);
  // Two passes, so the gain is one constant: the pad stays under the voice instead of rising in the quiet parts.
  const measured = await new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-i', mix, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('exit', (code) => (code ? reject(new Error(err.slice(-400))) : resolve(JSON.parse(err.slice(err.lastIndexOf('{'), err.lastIndexOf('}') + 1)))));
  });
  const norm = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`;
  await run(['-y', '-loglevel', 'error', '-i', video, '-i', mix, '-map', '0:v', '-map', '1:a', '-af', norm, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', OUT]);
  console.log(`written ${OUT}`);
}
await browser.close();
server.close();
