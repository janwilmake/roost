// The score and the sound effects, from ElevenLabs, into sound/. Needs ELEVENLABS_API_KEY.
//   node make-sound.mjs            everything that is not in sound/ yet
//   node make-sound.mjs music crow only these (made again)
// The score follows the film's seven scenes; each section is as long as its scene in video.html.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const FFMPEG = process.env.FFMPEG ?? '/Users/admin/.local/bin/ffmpeg';
const key = process.env.ELEVENLABS_API_KEY;
if (!key) throw new Error('Set ELEVENLABS_API_KEY.');
const dir = new URL('./sound/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });

const section = (section_name, duration_ms, positive_local_styles, negative_local_styles = []) => ({ section_name, duration_ms, positive_local_styles, negative_local_styles, lines: [] });
const MUSIC = {
  positive_global_styles: ['cinematic score', 'instrumental', 'storybook', 'warm', 'emotional arc from calm to chaos to triumph', 'high production value'],
  negative_global_styles: ['vocals', 'choir', 'singing', 'heavy metal', 'electronic dance', 'dubstep', 'comedic'],
  sections: [
    section('One', 6000, ['lone music box melody', 'delicate celesta', 'intimate', 'very sparse', 'curious', 'lots of space'], ['drums', 'bass', 'strings']),
    section('Many', 7000, ['pizzicato strings enter', 'playful staccato arpeggio', 'layers multiplying', 'accelerating', 'turning anxious'], ['brass', 'big drums']),
    section('Noise', 7500, ['dense busy string ostinato', 'ticking clock percussion', 'rising pitch', 'cluttered', 'overwhelming', 'tense'], ['warm', 'calm']),
    section('Waiting', 6500, ['tension holds on one high sustained violin note', 'slow low heartbeat pulse', 'unresolved', 'suspense'], ['melody', 'drums']),
    section('Night', 7000, ['sudden drop to near silence', 'soft low warm synth pad', 'distant', 'lonely', 'nocturnal'], ['percussion', 'melody', 'strings']),
    section('Dawn', 9000, ['slow swell of warm strings and french horns rising', 'then a bright triumphant full arrangement', 'folk acoustic guitar strums', 'hand claps', 'joyful sunrise'], ['dark', 'minor key']),
    section('Roost', 8500, ['warm confident main theme', 'acoustic guitar and strings', 'gentle final major chord ringing out', 'resolved'], ['abrupt ending', 'drums']),
  ],
};

const SFX = {
  typing: [1.8, 'fast soft typing on a laptop keyboard, close up, quiet room, ending on one enter key press'],
  crack: [1.5, 'a small egg shell cracking open, crisp and delicate, close up'],
  chirp: [1.0, 'a single tiny baby chick chirp, cute, close up, clean'],
  pop: [0.6, 'a soft bubbly pop, short, clean'],
  swarm: [6, 'dozens of baby chicks chirping and peeping all at once, getting louder and more chaotic'],
  pings: [7, 'many computer notification chimes and message pings overlapping, getting faster and more chaotic'],
  tick: [6.5, 'a mechanical wall clock ticking, close, dry, steady'],
  ping: [2, 'a single soft computer notification chime with a little reverb'],
  whoosh: [1.5, 'a deep airy cinematic whoosh transition'],
  night: [9, 'peaceful night in the countryside, crickets chirping, soft breeze, a distant owl'],
  crow: [3.5, 'a loud proud rooster crowing at dawn, close and clear, outdoors'],
  boom: [3, 'a deep warm cinematic impact boom with a long soft tail'],
  flutter: [1.6, 'a flurry of little chicks running, tiny feet pattering and wings fluttering'],
  shimmer: [2.5, 'a warm bright magical shimmer chime, gentle logo reveal'],
  birds: [9, 'early morning birdsong in the countryside at sunrise, gentle'],
  riser: [2, 'a cinematic riser, a reverse cymbal swell building tension, ending abruptly'],
  heartbeat: [6.5, 'a slow deep heartbeat, tense, close, cinematic'],
  stinger: [3, 'a warm triumphant orchestral hit, strings and brass, one major chord with a long tail'],
};

const toWav = (input, output) => execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', input, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', output]);
async function save(name, path, body) {
  const response = await fetch(`https://api.elevenlabs.io${path}`, { method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${name}: ElevenLabs answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  writeFileSync(`${dir}${name}.mp3`, Buffer.from(await response.arrayBuffer()));
  toWav(`${dir}${name}.mp3`, `${dir}${name}.wav`);
  console.log(`${name} done`);
}

const only = process.argv.slice(2);
const wanted = (name) => (only.length ? only.includes(name) : !existsSync(`${dir}${name}.wav`));
// The plan allows 4 requests at a time.
const jobs = [
  ...(wanted('music') ? [() => save('music', '/v1/music?output_format=mp3_44100_128', { composition_plan: MUSIC, model_id: 'music_v1' })] : []),
  ...Object.entries(SFX).filter(([name]) => wanted(name)).map(([name, [duration_seconds, text]]) => () => save(name, '/v1/sound-generation?output_format=mp3_44100_128', { text, duration_seconds, prompt_influence: 0.5 })),
];
await Promise.all(Array.from({ length: 3 }, async () => { while (jobs.length) await jobs.shift()(); }));
