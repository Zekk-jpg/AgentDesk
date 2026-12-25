// electron-builder hook (appxManifestCreated): writes the package version the Microsoft Store
// accepts. Its first part can't be 0 and its last must be 0, so 0.6.0 becomes 1.6.0.0. One is
// always added, also after 1.0.0, so that versions keep rising. The app still shows its own.
const fs = require('node:fs');

function storeVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`The Store needs a version like 1.2.3, not ${version}`);
  return `${Number(match[1]) + 1}.${match[2]}.${match[3]}.0`;
}

module.exports = async function setStoreVersion(manifestPath) {
  const { version } = require('../package.json');
  const manifest = fs.readFileSync(manifestPath, 'utf8');
  const changed = manifest.replace(/(<Identity\b[^>]*\bVersion=")[^"]*(")/, `$1${storeVersion(version)}$2`);
  if (changed === manifest) throw new Error('No package version found in the Store manifest');
  fs.writeFileSync(manifestPath, changed);
};
module.exports.storeVersion = storeVersion;
