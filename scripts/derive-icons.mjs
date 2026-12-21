#!/usr/bin/env node
// Derives every logo asset from assets/logo.png, the full badge on a plain, light background.
//
//   npm run icons [-- output-root]
//
// To change the logo, replace assets/logo.png and run the script. The output root defaults to the
// repository; pass another directory to preview the results without touching the repository.
//
// The script removes the background connected to the image edge, so light areas inside the badge
// survive, trims to the artwork, and draws the cutout on the application navy. The adaptive icon's
// background takes the same color from android/.../values/ic_launcher_background.xml.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const APP_BACKGROUND = "#08111f";
// How far a pixel may differ from the background color, per channel, and still count as background.
const BACKGROUND_TOLERANCE = 14;
// Edge pixels up to this distance are blended, which removes the light fringe around the cutout.
const FRINGE_DISTANCE = 72;
// The artwork's longer side as a share of the canvas's shorter side.
const TILE = 0.78;
const SPLASH = 0.37;
// Launchers mask these icons to a circle, so they are sized by the artwork's farthest pixel from its
// center. The values are the circle's diameter as a share of the canvas: the maskable safe zone, the
// 66 dp safe circle in Android's 108 dp adaptive layer, and a margin inside the legacy round icon.
const MASKABLE_CIRCLE = 0.8;
const FOREGROUND_CIRCLE = 66 / 108;
const ROUND_CIRCLE = 0.92;

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const outputRoot = path.resolve(process.argv[2] ?? repositoryRoot);
const master = path.join(repositoryRoot, "assets/logo.png");

const { data, info: { width, height } } = await sharp(master).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

// The background color is the average of the four corners.
const corners = [0, width - 1, (height - 1) * width, height * width - 1];
const background = [0, 1, 2].map((channel) =>
  Math.round(corners.reduce((sum, index) => sum + data[index * 4 + channel], 0) / corners.length));
const distance = (index) => Math.max(...background.map((value, channel) => Math.abs(data[index * 4 + channel] - value)));

const neighbors = (index) => {
  const x = index % width;
  return [
    x > 0 && index - 1,
    x < width - 1 && index + 1,
    index >= width && index - width,
    index < width * (height - 1) && index + width,
  ].filter((neighbor) => neighbor !== false);
};

const outside = new Uint8Array(width * height);
const stack = [];
const visit = (index) => {
  if (!outside[index] && distance(index) <= BACKGROUND_TOLERANCE) {
    outside[index] = 1;
    stack.push(index);
  }
};
for (let x = 0; x < width; x += 1) { visit(x); visit((height - 1) * width + x); }
for (let y = 0; y < height; y += 1) { visit(y * width); visit(y * width + width - 1); }
while (stack.length > 0) neighbors(stack.pop()).forEach(visit);

let left = width, top = height, right = -1, bottom = -1;
for (let index = 0; index < width * height; index += 1) {
  const offset = index * 4;
  if (outside[index]) {
    data.fill(0, offset, offset + 4);
    continue;
  }
  if (neighbors(index).some((neighbor) => outside[neighbor])) {
    const alpha = Math.min(1, Math.max(0.05, (distance(index) - BACKGROUND_TOLERANCE) / (FRINGE_DISTANCE - BACKGROUND_TOLERANCE)));
    for (let channel = 0; channel < 3; channel += 1) {
      const color = (data[offset + channel] - (1 - alpha) * background[channel]) / alpha;
      data[offset + channel] = Math.min(255, Math.max(0, Math.round(color)));
    }
    data[offset + 3] = Math.round(alpha * 255);
  }
  if (data[offset + 3] < 128) continue;
  const x = index % width;
  const y = (index - x) / width;
  left = Math.min(left, x);
  right = Math.max(right, x);
  top = Math.min(top, y);
  bottom = Math.max(bottom, y);
}
if (right < 0) throw new Error("The whole image matched the background color.");

const box = { left, top, width: right - left + 1, height: bottom - top + 1 };
const side = Math.max(box.width, box.height);
let reach = 0;
for (let index = 0; index < width * height; index += 1) {
  if (data[index * 4 + 3] < 128) continue;
  const x = index % width;
  const y = (index - x) / width;
  reach = Math.max(reach, Math.hypot(x + 0.5 - left - box.width / 2, y + 0.5 - top - box.height / 2));
}
const insideCircle = (diameter) => (diameter * side) / (2 * reach);

const cutout = sharp(data, { raw: { width, height, channels: 4 } });
const artwork = await cutout.clone().extract(box).png().toBuffer();
// Palette PNGs keep the files small; the installed web app stores public/ for offline use.
const encode = (image) => image.png({ palette: true, colours: 256, effort: 10 }).toBuffer();
const write = async (file, bytes) => {
  const target = path.join(outputRoot, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
};

async function draw(file, share, canvasWidth, { canvasHeight = canvasWidth, transparent = false, round = false } = {}) {
  const size = Math.round(Math.min(canvasWidth, canvasHeight) * share);
  const badge = await sharp(artwork).resize(size, size, { fit: "inside" }).toBuffer();
  const layers = [{ input: badge }];
  if (round) {
    const radius = canvasWidth / 2;
    layers.unshift({ input: Buffer.from(`<svg width="${canvasWidth}" height="${canvasWidth}"><circle cx="${radius}" cy="${radius}" r="${radius}" fill="${APP_BACKGROUND}"/></svg>`) });
  }
  const clear = transparent || round;
  const canvas = sharp({
    create: { width: canvasWidth, height: canvasHeight, channels: 4, background: clear ? { r: 0, g: 0, b: 0, alpha: 0 } : APP_BACKGROUND },
  }).composite(layers);
  const flattened = sharp(await canvas.png().toBuffer());
  // App Store Connect refuses an app icon that has an alpha channel.
  await write(file, await encode(clear ? flattened : flattened.removeAlpha()));
}

await write("assets/logo-transparent.png", await encode(cutout.clone()));
await write("public/logo.png", await encode(sharp(master).resize(1024, 1024)));
for (const size of [32, 64, 180, 192, 512]) await draw(`public/logo-${size}.png`, TILE, size);
await draw("public/logo-512-maskable.png", insideCircle(MASKABLE_CIRCLE), 512);

const iosAssets = "ios/App/App/Assets.xcassets";
await draw(`${iosAssets}/AppIcon.appiconset/AppIcon-512@2x.png`, TILE, 1024);
for (const suffix of ["", "-1", "-2"]) await draw(`${iosAssets}/Splash.imageset/splash-2732x2732${suffix}.png`, SPLASH, 2732);

const androidRes = "android/app/src/main/res";
for (const [density, scale] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
  const icons = `${androidRes}/mipmap-${density}`;
  await draw(`${icons}/ic_launcher_foreground.png`, insideCircle(FOREGROUND_CIRCLE), 108 * scale, { transparent: true });
  await draw(`${icons}/ic_launcher.png`, TILE, 48 * scale);
  await draw(`${icons}/ic_launcher_round.png`, insideCircle(ROUND_CIRCLE), 48 * scale, { round: true });
}
await draw(`${androidRes}/drawable/splash.png`, SPLASH, 480, { canvasHeight: 320 });
for (const [density, long, short] of [["mdpi", 480, 320], ["hdpi", 800, 480], ["xhdpi", 1280, 720], ["xxhdpi", 1600, 960], ["xxxhdpi", 1920, 1280]]) {
  await draw(`${androidRes}/drawable-land-${density}/splash.png`, SPLASH, long, { canvasHeight: short });
  await draw(`${androidRes}/drawable-port-${density}/splash.png`, SPLASH, short, { canvasHeight: long });
}

console.log(`Background rgb(${background.join(", ")}), artwork ${box.width} x ${box.height} at ${left}, ${top}. Wrote the icons to ${outputRoot}.`);
