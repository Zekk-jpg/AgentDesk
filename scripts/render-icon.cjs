// Renders build/icon.svg to the PNGs the app and electron-builder use, with Electron itself
// (no image libraries): the SVG is drawn on a canvas at each size. Run: npm run icons
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');
const outputs = [
  { file: path.join(root, 'build', 'icon.png'), size: 1024 }, // installers: .ico/.icns are made from it
  { file: path.join(root, 'resources', 'icon.png'), size: 256 } // the window icon on Windows and Linux
];

async function render(win, size) {
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image(${size}, ${size});
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, ${size}, ${size});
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
    for (const { file, size } of outputs) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await render(win, size));
      console.log(`${path.relative(root, file)}: ${size}x${size}`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
  app.quit();
});
