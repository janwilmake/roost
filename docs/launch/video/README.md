# Launch video

A 50-second film for Product Hunt, X and the landing page: 1920×1080, 30 fps, voice-over and burned-in captions.

- `lines.json`: the voice-over, one line per scene.
- `video.html`: the film as one page. `seek(t)` draws any moment, so every render is the same.
- `make-voice.mjs`: makes `voice/*.wav` and `voice/timing.json`. The scenes stretch to the length of each line.
- `render.mjs`: renders every frame with Playwright, then mixes the voice, a quiet pad and a whoosh at each cut.

```bash
npm install
node make-voice.mjs                        # macOS voice, a placeholder
ELEVENLABS_API_KEY=… node make-voice.mjs   # the real voice; ELEVEN_VOICE_ID picks another voice
node render.mjs --stills 2,20,40           # PNGs of those seconds in out/
node render.mjs                            # the film, to ~/Desktop/roost-launch.mp4 (OUT= changes it)
node render.mjs --mix-only                 # only the sound again, on the frames in out/video.mp4
```

The people and companies are fictional; the faces are the generated ones in `site/public/demo/`.
