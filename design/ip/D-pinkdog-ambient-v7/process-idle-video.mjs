import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pngModule from "../../../node_modules/.pnpm/pngjs@5.0.0/node_modules/pngjs/lib/png.js";
import { keyFrame, run } from "../D-pinkdog-video-v1/import-green-video.mjs";
import { refineMatte } from "../D-pinkdog-video-v4/refine-matte.mjs";

const { PNG } = pngModule;
const [action, ffmpeg, sourceArgument, outputArgument] = process.argv.slice(2);
if (
  !["stretch", "shake", "drowsy", "trot"].includes(action) ||
  !ffmpeg ||
  !sourceArgument ||
  !outputArgument
) {
  throw new Error(
    "Usage: node process-idle-video.mjs ACTION FFMPEG SOURCE NEW_OUTPUT_DIRECTORY",
  );
}

const source = path.resolve(sourceArgument);
const output = path.resolve(outputArgument);
const here = path.dirname(fileURLToPath(import.meta.url));
const referencePath = path.resolve(
  here,
  "../../../src/assets/atelier/companion-idle-video-v4.webm",
);
const size = 400;
const fps = 24;
// Keep the first neutral frame just before the first running movement.
const startFrame = action === "trot" ? 15 : 0;
const sha256 = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sourceHash = sha256(source);
const readPng = (file) => PNG.sync.read(fs.readFileSync(file));
const writePng = (file, png) =>
  fs.writeFileSync(file, PNG.sync.write(png), { flag: "wx" });
const ffprobe = path.join(path.dirname(ffmpeg), "ffprobe.exe");
const probe = JSON.parse(
  run(ffprobe, [
    "-v",
    "error",
    "-show_streams",
    "-show_format",
    "-of",
    "json",
    source,
  ]),
);
const input = probe.streams.find((stream) => stream.codec_type === "video");
if (!input || input.width !== input.height) {
  throw new Error("Expected the complete square Jimeng standing clip.");
}
if (fs.existsSync(output)) throw new Error("Choose a new output directory.");

const sourceFrames = path.join(output, "source-frames");
const alphaFrames = path.join(output, "alpha-frames");
fs.mkdirSync(sourceFrames, { recursive: true });
fs.mkdirSync(alphaFrames);
const ff = (...args) =>
  run(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args]);
const extraction = [`format=rgba,fps=${fps}`];
if (startFrame)
  extraction.push(`trim=start_frame=${startFrame}`, "setpts=PTS-STARTPTS");
ff(
  "-i",
  source,
  "-map",
  "0:v:0",
  "-vf",
  extraction.join(","),
  "-fps_mode",
  "passthrough",
  path.join(sourceFrames, "%06d.png"),
);
const names = fs
  .readdirSync(sourceFrames)
  .filter((name) => /^\d{6}\.png$/.test(name))
  .sort();
if (names.length + startFrame < 115 || names.length + startFrame > 125) {
  throw new Error("Review the unexpected clip duration.");
}

let residualGreenPixelsCleared = 0;
let minimumSourceMarginPixels = input.width;
let repairedTopBorderFrames = 0;
for (const name of names) {
  const raw = readPng(path.join(sourceFrames, name));
  const { png: keyed, metrics: key } = keyFrame(raw, {
    clearStrongConnectedGreen: true,
  });

  // Retain the v6 narrow hue band for dark green trapped between hair curls.
  for (let i = 0; i < raw.data.length; i += 4) {
    const r = raw.data[i],
      g = raw.data[i + 1],
      b = raw.data[i + 2];
    const peak = Math.max(r, b);
    if (keyed.data[i + 3] < 8 || g < 80 || g <= peak * 1.35 || g - peak < 32)
      continue;
    const hue = 120 + (60 * (b - r)) / (g - Math.min(r, b));
    if (hue < 80 || hue > 142) continue;
    keyed.data.fill(0, i, i + 4);
    residualGreenPixelsCleared++;
  }
  const { png, metrics: refinement } = refineMatte(keyed, raw, 0.35);
  if (
    key.protectedTealChanged ||
    refinement.coreChanged ||
    refinement.coreTealChanged
  ) {
    throw new Error(`Protected character color changed in ${name}.`);
  }
  const bounds = key.boundsInclusive;
  if (!bounds) throw new Error(`The silhouette vanished in ${name}.`);
  const { left, right, top, bottom } = bounds;
  const margin = Math.min(
    left,
    top,
    png.width - 1 - right,
    png.height - 1 - bottom,
  );
  const preKeyBorder = Math.min(
    left,
    png.width - 1 - right,
    png.height - 1 - bottom,
  );
  if (preKeyBorder < 2 || (action !== "shake" && margin < 2))
    throw new Error(`The silhouette touches the frame border in ${name}.`);
  // Jimeng's most upright ears briefly touch the top of the source. Taper
  // the clipped edge and ease that small strip down into the original canvas.
  // The eyes, feet, motion framing, and all other rows retain their scale.
  if (action === "shake" && top < 24) {
    if (top < 2) repairedTopBorderFrames++;
    const rows = 72;
    const strength = 12 * (1 - Math.max(0, top) / 24);
    const original = Buffer.from(png.data.subarray(0, png.width * rows * 4));
    const stride = png.width * 4;
    for (let y = 0; y < rows; y++) {
      const sourceY = y - strength * (1 - y / rows) ** 2;
      const near = Math.round(sourceY);
      const start = y * stride;
      if (near < 0) {
        png.data.fill(0, start, start + stride);
        continue;
      }
      original.copy(png.data, start, near * stride, (near + 1) * stride);
      if (sourceY < 7) {
        const fade = Math.min(1, Math.max(0, sourceY / 7));
        for (let i = start + 3; i < start + stride; i += 4)
          png.data[i] = Math.round(png.data[i] * fade);
      }
    }
  }
  minimumSourceMarginPixels = Math.min(minimumSourceMarginPixels, margin);
  writePng(path.join(alphaFrames, name), png);
}

const scale = `format=gbrap,premultiply=inplace=1:planes=7,scale=${size}:${size}:flags=lanczos,unpremultiply=inplace=1:planes=7`;
const video = path.join(output, `companion-${action}-video-v7.webm`);
ff(
  "-framerate",
  String(fps),
  "-i",
  path.join(alphaFrames, "%06d.png"),
  "-vf",
  `${scale},format=yuva420p`,
  "-an",
  "-c:v",
  "libvpx-vp9",
  "-pix_fmt",
  "yuva420p",
  "-crf",
  "22",
  "-b:v",
  "0",
  "-auto-alt-ref",
  "0",
  "-deadline",
  "good",
  "-cpu-used",
  "4",
  "-row-mt",
  "1",
  video,
);

const baselineFile = path.join(output, "v4-reference.png");
ff("-c:v", "libvpx-vp9", "-i", referencePath, "-frames:v", "1", baselineFile);
const sampleFrames = [0, 8, 18, 27, 36, 48, 72, 96, names.length - 1];
const select = sampleFrames.map((frame) => `eq(n\\,${frame})`).join("+");
ff(
  "-c:v",
  "libvpx-vp9",
  "-i",
  video,
  "-vf",
  `select=${select}`,
  "-fps_mode",
  "passthrough",
  path.join(output, "sample-%02d.png"),
);

const baseline = readPng(baselineFile);
if (baseline.width !== size || baseline.height !== size) {
  throw new Error("The installed standing baseline must use the same canvas.");
}
const samples = sampleFrames.map((frame, index) => ({
  frame,
  png: readPng(
    path.join(output, `sample-${String(index + 1).padStart(2, "0")}.png`),
  ),
}));
const baselineSupport = supportRows(baseline);
const baselineEyes = eyeGeometry(baseline);
const decoded = samples.map(({ frame, png }) => {
  let intersection = 0,
    union = 0,
    transparent = 0,
    opaqueGreen = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i],
      g = png.data[i + 1],
      b = png.data[i + 2];
    const alpha = png.data[i + 3];
    if (alpha < 8) transparent++;
    if (alpha >= 128 && baseline.data[i + 3] >= 128) intersection++;
    if (alpha >= 128 || baseline.data[i + 3] >= 128) union++;
    if (alpha >= 200 && g >= 65 && g >= Math.max(r, b) + 40) opaqueGreen++;
  }
  const transparentFraction = transparent / (size * size);
  if (
    png.width !== size ||
    png.height !== size ||
    transparentFraction < 0.1 ||
    transparentFraction > 0.9
  ) {
    throw new Error(`Decoded alpha or canvas invalid at frame ${frame}.`);
  }
  return {
    frame,
    timeSeconds: frame / fps,
    transparentFraction,
    opaqueGreenPixels: opaqueGreen,
    silhouetteIoU: intersection / union,
    bootSupportRows: supportRows(png),
    eyes: eyeGeometry(png),
  };
});

function supportRows(png) {
  // The neutral stance puts both soles in these horizontal bands. A lifted
  // boot can leave its band, so this measure is diagnostic during motion.
  return [
    [171, 196],
    [200, 224],
  ].map(([left, right]) => {
    const rows = [];
    for (let x = left; x <= right; x++) {
      for (let y = 397; y >= 300; y--) {
        if (png.data[(y * png.width + x) * 4 + 3] >= 128) {
          rows.push(y);
          break;
        }
      }
    }
    rows.sort((a, b) => a - b);
    return rows[Math.floor(rows.length * 0.75)] ?? null;
  });
}

function eyeGeometry(png) {
  // Restrict teal sampling to the neutral eye regions, well above jewelry.
  const centers = [
    [151, 193],
    [201, 242],
  ].map(([left, right]) => {
    let xSum = 0,
      ySum = 0,
      count = 0;
    for (let y = 109; y < 161; y++) {
      for (let x = left; x <= right; x++) {
        const i = (y * png.width + x) * 4;
        const r = png.data[i],
          g = png.data[i + 1],
          b = png.data[i + 2];
        if (png.data[i + 3] < 248 || b < g || g - r < 12 || b - r < 25)
          continue;
        xSum += x;
        ySum += y;
        count++;
      }
    }
    return count > 20
      ? { x: xSum / count, y: ySum / count, area: count }
      : null;
  });
  const [left, right] = centers;
  return {
    centers,
    interpupillaryDistance:
      left && right ? Math.hypot(right.x - left.x, right.y - left.y) : null,
  };
}

// QA composites use the same scale for every frame and show the real v4
// baseline in the first cell. The line marks the v4 neutral boot floor.
const cells = [baseline, ...samples.map(({ png }) => png)];
const cell = 240;
const columns = 5;
const gap = 6;
const sheet = new PNG({
  width: columns * cell + (columns + 1) * gap,
  height: 4 * cell + 5 * gap,
});
for (let i = 0; i < sheet.data.length; i += 4)
  sheet.data.set([98, 81, 94, 255], i);
for (const [index, png] of cells.entries()) {
  const left = gap + (index % columns) * (cell + gap);
  const top = gap + Math.floor(index / columns) * 2 * (cell + gap);
  for (const [theme, bg] of [
    [241, 232, 239],
    [44, 34, 45],
  ].entries()) {
    for (let y = 0; y < cell; y++) {
      const sourceY = Math.floor((y * size) / cell);
      const color =
        sourceY === Math.max(...baselineSupport) ? [186, 143, 165] : bg;
      for (let x = 0; x < cell; x++) {
        const sourceX = Math.floor((x * size) / cell);
        const p = (sourceY * size + sourceX) * 4;
        const dest =
          ((top + theme * (cell + gap) + y) * sheet.width + left + x) * 4;
        const a = png.data[p + 3] / 255;
        for (let c = 0; c < 3; c++) {
          sheet.data[dest + c] = Math.round(
            png.data[p + c] * a + color[c] * (1 - a),
          );
        }
      }
    }
  }
}
writePng(path.join(output, "fit-light-dark.png"), sheet);

if (sha256(source) !== sourceHash)
  throw new Error("Source changed during processing.");
const report = {
  action,
  source: path.relative(process.cwd(), source).replaceAll("\\", "/"),
  sourceSha256: sourceHash,
  native: {
    width: input.width,
    height: input.height,
    fps: input.r_frame_rate,
    duration: probe.format.duration,
  },
  width: size,
  height: size,
  fps,
  trimmedOpeningSeconds: startFrame / fps,
  frames: names.length,
  durationSeconds: names.length / fps,
  minimumSourceMarginPixels,
  repairedTopBorderFrames,
  residualGreenPixelsCleared,
  protectedChanges: 0,
  baseline: {
    file: path.basename(referencePath),
    bootSupportRows: baselineSupport,
    eyes: baselineEyes,
  },
  asset: {
    file: path.basename(video),
    bytes: fs.statSync(video).size,
    sha256: sha256(video),
  },
  decoded,
};
fs.writeFileSync(
  path.join(output, "processing-report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
  { flag: "wx" },
);
console.log(
  JSON.stringify({ ...report, decoded: [decoded[0], decoded.at(-1)] }, null, 2),
);
