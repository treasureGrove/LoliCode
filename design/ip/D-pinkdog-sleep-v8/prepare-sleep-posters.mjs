import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pngModule from "../../../node_modules/.pnpm/pngjs@5.0.0/node_modules/pngjs/lib/png.js";

const { PNG } = pngModule;
const [ffmpeg, drowsyBuild, destination] = process.argv.slice(2);
if (!ffmpeg || !drowsyBuild || !destination) {
  throw new Error(
    "Usage: node prepare-sleep-posters.mjs FFMPEG V7_DROWSY_BUILD NEW_OUTPUT_DIRECTORY",
  );
}

const assets = resolve("src/assets/atelier");
const dir = resolve(destination);
const standingFrame = join(resolve(drowsyBuild), "alpha-frames", "000073.png");
const v7Source =
  "design/ip/D-pinkdog-ambient-v7/source-videos/drowsy-seedance20-square.mp4";
mkdirSync(dir);

function ff(...args) {
  const result = spawnSync(ffmpeg, ["-v", "error", ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString("utf8"));
  return result.stdout;
}

const poses = [
  {
    pose: "standing",
    file: "companion-sleep-poster-v8.webp",
    awake: "companion-video-poster-v4.webp",
    source: v7Source,
    frame: 72,
    display: [192, 192],
    contactY: 0.93,
  },
  {
    pose: "sit",
    file: "companion-sit-sleep-poster-v8.webp",
    awake: "companion-sit-poster-v5.webp",
    source: "src/assets/atelier/companion-sit-video-v5.webm",
    frame: 30,
    display: [192, 192],
    contactY: 0.738,
  },
  {
    pose: "lie",
    file: "companion-lie-sleep-poster-v8.webp",
    awake: "companion-lie-poster-v5.webp",
    source: "src/assets/atelier/companion-lie-video-v5.webm",
    frame: 42,
    display: [201, 134],
    contactY: 0.8,
  },
];

const premultipliedScale = (width, height) =>
  `format=gbrap,premultiply=inplace=1:planes=7,scale=${width}:${height}:flags=lanczos,unpremultiply=inplace=1:planes=7`;
const sha256 = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const readFrame = (file, filter) =>
  PNG.sync.read(
    ff(
      "-i",
      file,
      ...(filter ? ["-vf", filter] : []),
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "-",
    ),
  );

// Each top-row awake pose and bottom-row sleeping pose uses its actual
// CSS dimensions, with the support line fixed at the same height per row.
const cell = 225;
const row = 249;
const supportRow = 183;
const sheet = new PNG({ width: cell * 3 + 16, height: row * 2 + 12 });
function proof(img, col, index, baseline) {
  const left = 4 + col * (cell + 4);
  const top = 4 + index * row;
  for (let y = 0; y < row - 4; y++) {
    for (let x = 0; x < cell; x++) {
      const px = ((y + top) * sheet.width + left + x) * 4;
      const rgb = y === supportRow ? [211, 167, 185] : [248, 236, 242];
      sheet.data.set([...rgb, 255], px);
    }
  }
  const ax = left + Math.round((cell - img.width) / 2);
  const ay = top + supportRow - baseline;
  for (let y = 0; y < img.height; y++) {
    const to = ay + y;
    if (to < top || to >= top + row - 4) continue;
    for (let x = 0; x < img.width; x++) {
      const from = (y * img.width + x) * 4;
      const px = (to * sheet.width + ax + x) * 4;
      const opacity = img.data[from + 3] / 255;
      for (let c = 0; c < 3; c++) {
        sheet.data[px + c] = Math.round(
          img.data[from + c] * opacity + sheet.data[px + c] * (1 - opacity),
        );
      }
    }
  }
}

function canvasStats(img) {
  let clear = 0,
    maxY = -1;
  for (let i = 3; i < img.data.length; i += 4) {
    const alpha = img.data[i];
    if (alpha < 8) clear++;
    if (alpha >= 128) maxY = Math.floor((i - 3) / 4 / img.width);
  }
  return {
    clearFraction: clear / (img.width * img.height),
    deepestOpaqueRow: maxY,
  };
}

for (let i = 0; i < sheet.data.length; i += 4)
  sheet.data.set([234, 222, 230, 255], i);

const report = [];
for (const [col, pose] of poses.entries()) {
  const output = join(dir, pose.file);
  const isStanding = pose.pose === "standing";
  ff(
    "-n",
    ...(isStanding
      ? [
          "-i",
          standingFrame,
          "-vf",
          `${premultipliedScale(400, 400)},format=bgra`,
        ]
      : [
          "-c:v",
          "libvpx-vp9",
          "-i",
          resolve(pose.source),
          "-vf",
          `select=eq(n\\,${pose.frame}),format=bgra`,
        ]),
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-lossless",
    "1",
    "-compression_level",
    "6",
    output,
  );
  const image = readFrame(output, "format=rgba");
  const awake = readFrame(join(assets, pose.awake), "format=rgba");
  const stats = canvasStats(image);
  if (
    image.width !== awake.width ||
    image.height !== awake.height ||
    stats.clearFraction < 0.3 ||
    stats.deepestOpaqueRow < 0
  )
    throw new Error(`Canvas or alpha mismatch: ${pose.file}`);

  const [width, height] = pose.display;
  const filter = premultipliedScale(width, height) + ",format=rgba";
  const contact = Math.round(height * pose.contactY);
  proof(readFrame(join(assets, pose.awake), filter), col, 0, contact);
  proof(readFrame(output, filter), col, 1, contact);
  report.push({
    ...pose,
    timeSeconds: pose.frame / 24,
    sourceSha256: sha256(resolve(pose.source)),
    preparation: isStanding
      ? "Pre-encode PNG from the v7 drowsy matte pipeline."
      : "Alpha decoded directly from the v5 runtime footage.",
    width: image.width,
    height: image.height,
    bytes: readFileSync(output).byteLength,
    sha256: sha256(output),
    ...stats,
    awakeDeepestOpaqueRow: canvasStats(awake).deepestOpaqueRow,
  });
}

writeFileSync(join(dir, "awake-and-sleep.png"), PNG.sync.write(sheet), {
  flag: "wx",
});
writeFileSync(
  join(dir, "asset-report.json"),
  JSON.stringify(report, null, 2) + "\n",
  { flag: "wx" },
);
