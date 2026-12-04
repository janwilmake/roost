// The voice-over: one WAV per line in voice/, and voice/timing.json with each line's length.
// With ELEVENLABS_API_KEY set, the lines come from ElevenLabs; without it, from the macOS voice in SAY_VOICE (a placeholder).
// ELEVEN_VOICE_ID picks the ElevenLabs voice; the default is "Brian", a warm narrator.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const FFMPEG = process.env.FFMPEG ?? '/Users/admin/.local/bin/ffmpeg';
const lines = JSON.parse(readFileSync(new URL('./lines.json', import.meta.url), 'utf8'));
const dir = new URL('./voice/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });

const key = process.env.ELEVENLABS_API_KEY;
const voice = process.env.ELEVEN_VOICE_ID ?? 'nPczCjzI2devNBz1zQrb';
const toWav = (input, output) => execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', input, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', output]);

for (const [n, text] of lines.entries()) {
  const base = `${dir}${String(n + 1).padStart(2, '0')}`;
  if (key) {
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_192`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        model_id: process.env.ELEVEN_MODEL ?? 'eleven_multilingual_v2',
        previous_text: lines[n - 1],
        next_text: lines[n + 1],
        voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.25, use_speaker_boost: true },
      }),
    });
    if (!response.ok) throw new Error(`ElevenLabs answered ${response.status} for line ${n + 1}: ${(await response.text()).slice(0, 200)}`);
    writeFileSync(`${base}.mp3`, Buffer.from(await response.arrayBuffer()));
    toWav(`${base}.mp3`, `${base}.wav`);
  } else {
    execFileSync('say', ['-v', process.env.SAY_VOICE ?? 'Samantha', '-r', process.env.SAY_RATE ?? '172', '-o', `${base}.aiff`, text]);
    toWav(`${base}.aiff`, `${base}.wav`);
  }
}

// A 16-bit mono WAV at 48 kHz: the length is the data size over 96,000 bytes a second.
const timing = lines.map((text, n) => {
  const wav = readFileSync(`${dir}${String(n + 1).padStart(2, '0')}.wav`);
  const data = wav.indexOf('data');
  return { text, seconds: wav.readUInt32LE(data + 4) / 96_000 };
});
writeFileSync(`${dir}timing.json`, JSON.stringify({ source: key ? 'elevenlabs' : 'say', lines: timing }, null, 2));
console.log(timing.map((line, n) => `${n + 1}: ${line.seconds.toFixed(2)} s`).join('\n'));
