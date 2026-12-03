// Downloads the offline wake-word model (~41 MB) into ./models so the installer can bundle it.
// The app also downloads it on first use, so this is optional for `npm start`.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const FILE = 'vosk-model-small-en-us-0.15.tar.gz';
const URLS = [
  `https://raw.githubusercontent.com/ccoreilly/vosk-browser/gh-pages/models/${FILE}`,
  `https://ccoreilly.github.io/vosk-browser/models/${FILE}`,
];
const dest = `models/${FILE}`;
if (fs.existsSync(dest) && fs.statSync(dest).size > 30_000_000) {
  console.log('Wake-word model already present.');
  process.exit(0);
}
fs.mkdirSync('models', { recursive: true });
for (const url of URLS) {
  try {
    console.log(`Downloading ${url} …`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(`${dest}.part`));
    fs.renameSync(`${dest}.part`, dest);
    console.log(`Saved ${dest} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
    process.exit(0);
  } catch (e) {
    console.warn(`  failed: ${e.message}`);
  }
}
console.error('Could not download the wake-word model. The app will try again on first use.');
process.exit(0);
