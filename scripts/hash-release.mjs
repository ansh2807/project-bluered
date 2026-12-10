// Manual fallback: `node scripts/hash-release.mjs [folder]` writes <file>.exe.sha256 for each
// installer in the folder (default: release/). electron-builder already does this via
// scripts/after-artifacts.cjs; use this when re-uploading an installer by hand.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { writeChecksums } = createRequire(import.meta.url)('./after-artifacts.cjs');
const dir = path.resolve(process.argv[2] ?? 'release');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.exe$/i.test(f)).map((f) => path.join(dir, f)) : [];
if (!files.length) { console.error(`No .exe installers in ${dir}`); process.exit(1); }
const out = await writeChecksums(files);
console.log(`Wrote ${out.length} checksum file(s).`);
