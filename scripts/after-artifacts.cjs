// electron-builder afterAllArtifactBuild hook: writes "<installer>.sha256" next to every
// .exe it built, and returns those paths so they are published with the release.
// BlueRed's in-app updater downloads this file and refuses an installer whose hash differs.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

async function writeChecksums(artifactPaths) {
  const out = [];
  for (const file of artifactPaths || []) {
    if (!/\.exe$/i.test(file) || !fs.existsSync(file)) continue;
    const hash = await sha256File(file);
    const sumFile = `${file}.sha256`;
    // sha256sum format: "<hash>  <file name>"
    fs.writeFileSync(sumFile, `${hash}  ${path.basename(file)}\n`);
    console.log(`  • sha256 ${path.basename(file)} = ${hash}`);
    out.push(sumFile);
  }
  return out;
}

module.exports = async function afterAllArtifactBuild(buildResult) {
  return writeChecksums(buildResult && buildResult.artifactPaths);
};
module.exports.default = module.exports;
module.exports.writeChecksums = writeChecksums;
