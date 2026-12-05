# Launch film

A 51-second brand film for Product Hunt, X and the landing page: 1920×1080, 30 fps, voice-over, an original score, sound effects and burned-in captions. It shows the problem and the brand, never the features.

Seven scenes: **One** (an egg on a terminal hatches: one agent), **Many** (the windows multiply on each spoken number), **Noise** (a wall of agents and the questions nobody can answer), **Waiting** (the dive to the one that has waited an hour), **Night** (a farm at night, chicks lost in the dark), **Dawn** (the rooster crows, the flock falls in line), **Roost** (the logo: "Rule the roost.").

- `lines.json`: the voice-over, one line per voice cue.
- `video.html`: the film, drawn on one canvas. `seek(t)` draws any moment, so every render is the same. `setup()` lists the voice, score and effect cues.
- `make-voice.mjs`: the voice in `voice/` (ElevenLabs "George" on Eleven v4) and each word's start time (mlx_whisper), so cuts land on words.
- `make-sound.mjs`: the score and the effects in `sound/` (ElevenLabs Music and Sound Effects). The score's sections match the scene lengths.
- `render.mjs`: renders every frame with Playwright, then mixes the voice, the score (lower at night, ducked under the voice) and the effects.

```bash
npm install
export ELEVENLABS_API_KEY=…                 # 1Password Employee, "ElevenLabs API key"
node make-voice.mjs                        # without the key: the macOS voice, a placeholder
node make-sound.mjs                        # what is missing in sound/; `node make-sound.mjs music crow` makes those again
node render.mjs --stills 2,20,40           # PNGs of those seconds in out/
node render.mjs                            # the film, to ~/Desktop/roost-launch.mp4 (OUT= changes it)
node render.mjs --mix-only                 # only the sound again, on the frames in out/video.mp4
```

The window titles and logs are made up.
