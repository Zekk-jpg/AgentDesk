// After a file is signed outside electron-builder (SignPath signs the finished installer),
// its bytes change, so the updater's checksums no longer match. This rebuilds the file's
// .blockmap and rewrites its sha512 and size in latest.yml.
//
//   node scripts/refresh-update-info.cjs <installer> <latest.yml>
const fs = require('node:fs');
const path = require('node:path');

const builderLib = path.dirname(require.resolve('app-builder-lib/package.json'));
const { buildBlockMap } = require(path.join(builderLib, 'out', 'targets', 'blockmap', 'blockmap'));
const yaml = require(require.resolve('js-yaml', { paths: [builderLib] }));

async function main() {
  const [installer, latestYml] = process.argv.slice(2);
  if (!installer || !latestYml) {
    console.error('Usage: node scripts/refresh-update-info.cjs <installer> <latest.yml>');
    process.exit(2);
  }
  const name = path.basename(installer);
  const info = yaml.load(fs.readFileSync(latestYml, 'utf8'));
  const entry = (info.files ?? []).find((f) => f.url === name);
  if (!entry) throw new Error(`${latestYml} does not list ${name}`);

  // Same settings electron-builder uses for an NSIS installer's separate blockmap.
  const { sha512, size } = await buildBlockMap(installer, 'gzip', `${installer}.blockmap`);
  if (size !== fs.statSync(installer).size) throw new Error('Blockmap size does not match the file');

  entry.sha512 = sha512;
  entry.size = size;
  if (info.path === name) info.sha512 = sha512;
  fs.writeFileSync(latestYml, yaml.dump(info, { lineWidth: -1 }));
  console.log(`${name}: ${size} bytes, sha512 ${sha512.slice(0, 16)}...`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
