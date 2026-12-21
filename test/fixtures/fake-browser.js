// Loaded with `node --import`: the server talks to the fakes in this folder instead of Chrome, Safari, Claude Desktop and T3 Code.
import { register } from 'node:module';

register('./fake-browser-hooks.js', import.meta.url);
