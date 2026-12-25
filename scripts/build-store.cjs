// Builds the Microsoft Store package from an app that is already built (npm run dist:store).
// It uses makeappx and makepri of the installed Windows SDK: the copies electron-builder
// downloads don't run on current Windows 11.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const bin = path.join(process.env['ProgramFiles(x86)'] ?? '', 'Windows Kits', '10', 'bin');
const kit = (fs.existsSync(bin) ? fs.readdirSync(bin) : [])
  .filter((name) => /^10\.0\.\d+\.\d+$/.test(name) && fs.existsSync(path.join(bin, name, 'x64', 'makeappx.exe')))
  .sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]))
  .at(-1);
if (!kit) {
  console.error('The Windows SDK is needed to build the Store package (Visual Studio Installer, or winget install Microsoft.WindowsSDK.10.0.26100).');
  process.exit(1);
}

const cli = path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js');
const args = ['--config', 'electron-builder.store.yml', '--win', 'appx', '--publish', 'never', ...process.argv.slice(2)];
const result = spawnSync(process.execPath, [cli, ...args], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_BUILDER_WINDOWS_KITS_PATH: path.join(bin, kit, 'x64') }
});
process.exit(result.status ?? 1);
