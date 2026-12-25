// Renders build/icon.svg to the PNGs the app and electron-builder use, with Electron itself
// (no image libraries): the SVG is drawn on a canvas at each size. Run: npm run icons
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');
const outputs = [
  { file: path.join(root, 'build', 'icon.png'), size: 1024 }, // installers: .ico/.icns are made from it
  { file: path.join(root, 'resources', 'icon.png'), size: 256 }, // the window icon on Windows and Linux
  ...storeLogos()
];

/** Logos of the Microsoft Store package; the names are fixed by Windows and electron-builder. */
function storeLogos() {
  const dir = path.join(root, 'build', 'appx');
  const logos = [];
  for (const [name, size] of [['StoreLogo', 50], ['Square44x44Logo', 44], ['SmallTile', 71], ['Square150x150Logo', 150], ['LargeTile', 310]]) {
    for (const scale of [100, 200]) logos.push({ file: path.join(dir, `${name}.scale-${scale}.png`), size: Math.round((size * scale) / 100) });
  }
  for (const scale of [1, 2]) logos.push({ file: path.join(dir, `Wide310x150Logo.scale-${scale * 100}.png`), size: 150 * scale, width: 310 * scale });
  // Taskbar and Start list, without a coloured plate behind the icon.
  for (const size of [16, 24, 32, 48, 256]) {
    for (const plate of ['', '_altform-unplated']) logos.push({ file: path.join(dir, `Square44x44Logo.targetsize-${size}${plate}.png`), size });
  }
  return logos;
}

async function render(win, size, width = size) {
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image(${size}, ${size});
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = ${width};
      canvas.height = ${size};
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, ${(width - size) / 2}, 0, ${size}, ${size});
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('the SVG did not load'));
    img.src = ${JSON.stringify(svgUrl)};
  })`);
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false });
    await win.loadURL('data:text/html,<html><body></body></html>');
    for (const { file, size, width } of outputs) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await render(win, size, width));
      console.log(`${path.relative(root, file)}: ${width ?? size}x${size}`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
  app.quit();
});
