// Loaded with `node --import`: the server's browser adapter talks to browser-app.fake.js instead of Chrome and Safari.
import { register } from 'node:module';

register('./fake-browser-hooks.js', import.meta.url);
