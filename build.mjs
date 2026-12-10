// Bundles main, preload and renderer with esbuild, then copies static HUD assets.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const prod = process.argv.includes('--prod');
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/renderer', { recursive: true });

const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'info' };

await Promise.all([
  build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'bufferutil', 'utf-8-validate'] }),
  build({ ...common, entryPoints: ['src/whiteboard/board.ts'], outfile: 'dist/renderer/whiteboard/board.js', platform: 'browser', format: 'iife', target: 'chrome130' }),
  build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/renderer/hud.ts'], outfile: 'dist/renderer/hud.js', platform: 'browser', format: 'iife', target: 'chrome130' }),
]);

cpSync('src/renderer/index.html', 'dist/renderer/index.html');
cpSync('src/renderer/hud.css', 'dist/renderer/hud.css');
cpSync('build/icon.png', 'dist/icon.png');
// Whiteboard window and the phone companion web app
for (const f of ['index.html', 'board.css']) cpSync(`src/whiteboard/${f}`, `dist/renderer/whiteboard/${f}`);
cpSync('src/phone', 'dist/phone', { recursive: true });
// Offline wake-word engine (worker + WASM) — loaded by the HUD from app://bluered/vosk/
mkdirSync('dist/renderer/vosk', { recursive: true });
for (const f of ['vosk.worker.js', 'vosk.wasm']) cpSync(`node_modules/@lichess-org/vosk-browser/dist/${f}`, `dist/renderer/vosk/${f}`);
console.log('BlueRed build complete.');
