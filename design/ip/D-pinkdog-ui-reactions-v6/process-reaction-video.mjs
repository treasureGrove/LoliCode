import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import pngModule from "../../../node_modules/.pnpm/pngjs@5.0.0/node_modules/pngjs/lib/png.js";
import { keyFrame, run } from "../D-pinkdog-video-v1/import-green-video.mjs";
import { refineMatte } from "../D-pinkdog-video-v4/refine-matte.mjs";

const { PNG } = pngModule;
const [kind, ffmpeg, sourceArgument, outputArgument, manualCrop] =
  process.argv.slice(2);
if (
  !["lie", "sit"].includes(kind) ||
  !ffmpeg ||
  !sourceArgument ||
  !outputArgument
) {
  throw new Error(
    "Usage: node process-reaction-video.mjs lie|sit FFMPEG SOURCE NEW_OUTPUT_DIR [crop=w:h:x:y]",
  );
}

const source = path.resolve(sourceArgument);
const output = path.resolve(outputArgument);
if (fs.existsSync(output)) throw new Error("Choose a new output directory.");
const sha256 = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sourceHash = sha256(source);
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
const nativeRatio = kind === "lie" ? 4 / 3 : 1;
if (!input || Math.abs(input.width / input.height - nativeRatio) > 0.015) {
  throw new Error(
    `Expected the full ${kind === "lie" ? "4:3" : "1:1"} Jimeng source.`,
  );
}

// Preserve the same normalized 3:2 crop as v5, including its one-pixel
// horizontal crop when the Jimeng source is 1112×834.
const cropWidth = input.width - (input.width % 6);
const cropHeight = (cropWidth * 2) / 3;
const cropX = Math.floor((input.width - cropWidth) / 2);
const cropY = Math.floor((input.height - cropHeight) / 2);
const crop =
  manualCrop ||
  (kind === "lie" ? `crop=${cropWidth}:${cropHeight}:${cropX}:${cropY}` : null);
const fps = 24;
const width = kind === "lie" ? 768 : 640;
const height = kind === "lie" ? 512 : 640;
const sourceFrames = path.join(output, "source-frames");
const alphaFrames = path.join(output, "alpha-frames");
fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(sourceFrames);
fs.mkdirSync(alphaFrames);

const filter = ["format=rgba", crop, `fps=${fps}`].filter(Boolean).join(",");
run(ffmpeg, [
  "-hide_banner",
  "-loglevel",
  "error",
  "-i",
  source,
  "-map",
  "0:v:0",
  "-vf",
  filter,
  "-fps_mode",
  "passthrough",
  path.join(sourceFrames, "%06d.png"),
]);
const names = fs
  .readdirSync(sourceFrames)
  .filter((name) => /^\d{6}\.png$/.test(name))
  .sort();
if (names.length < 115 || names.length > 125)
  throw new Error("Review the unexpected clip duration.");

const perFrame = [];
for (const name of names) {
  const sourcePng = path.join(sourceFrames, name);
  const raw = PNG.sync.read(fs.readFileSync(sourcePng));
  const { png: keyed, metrics: key } = keyFrame(raw, {
    clearStrongConnectedGreen: true,
  });

  // Video compression can darken isolated background trapped in hair gaps.
  // The stricter hue/excess combination catches those gaps without keying
  // turquoise eyes, gems, olive shadows, or amber embroidery.
  let greenResidueCleared = 0;
  for (let i = 0; i < raw.data.length; i += 4) {
    if (keyed.data[i + 3] < 8) continue;
    const [r, g, b] = raw.data.subarray(i, i + 3);
    const peak = Math.max(r, b);
    if (g < 80 || g <= peak * 1.35 || g - peak < 32) continue;
    const hue = 120 + (60 * (b - r)) / (g - Math.min(r, b));
    if (hue < 80 || hue > 142) continue;
    keyed.data.fill(0, i, i + 4);
    greenResidueCleared++;
  }
  const { png, metrics: refinement } = refineMatte(keyed, raw, 0.35);
  if (
    key.protectedTealChanged ||
    refinement.coreChanged ||
    refinement.coreTealChanged
  ) {
    throw new Error(`Protected character color changed in ${name}.`);
  }
  const { left, right, top, bottom } = key.boundsInclusive ?? {};
  if (
    !(left >= 2 && right < png.width - 2 && top >= 2 && bottom < png.height - 2)
  ) {
    throw new Error(
      `Foreground reaches crop boundary in ${name}. Review the native video and framing.`,
    );
  }
  fs.writeFileSync(path.join(alphaFrames, name), PNG.sync.write(png), {
    flag: "wx",
  });
  perFrame.push({
    name,
    sourceSha256: sha256(sourcePng),
    key,
    greenResidueCleared,
    refinement,
  });
}

const scale = `format=gbrap,premultiply=inplace=1:planes=7,scale=${width}:${height}:flags=lanczos,unpremultiply=inplace=1:planes=7`;
const action = kind === "lie" ? "attentive" : "fidget";
const video = path.join(output, `companion-${kind}-${action}-video-v6.webm`);
run(ffmpeg, [
  "-hide_banner",
  "-loglevel",
  "error",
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
  "20",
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
]);

const decoded = [];
const previewFrames = [0, 8, 24, 48, 84, names.length - 1];
for (const frame of previewFrames) {
  const file = path.join(output, `decoded-${frame}.png`);
  run(ffmpeg, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-c:v",
    "libvpx-vp9",
    "-i",
    video,
    "-vf",
    `select=eq(n\\,${frame})`,
    "-frames:v",
    "1",
    file,
  ]);
  const png = PNG.sync.read(fs.readFileSync(file));
  let transparent = 0;
  let opaqueGreenPixels = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i];
    const g = png.data[i + 1];
    const b = png.data[i + 2];
    const alpha = png.data[i + 3];
    if (alpha < 8) transparent++;
    if (alpha >= 200 && g >= 65 && g >= Math.max(r, b) + 40)
      opaqueGreenPixels++;
  }
  const transparentFraction = transparent / (width * height);
  if (
    png.width !== width ||
    png.height !== height ||
    transparentFraction < 0.1 ||
    transparentFraction > 0.9
  ) {
    throw new Error(`Decoded WebM alpha check failed at frame ${frame}.`);
  }
  decoded.push({
    frame,
    file: path.basename(file),
    transparentFraction,
    opaqueGreenPixels,
  });
}

if (sha256(source) !== sourceHash)
  throw new Error("Source changed during processing.");
const report = {
  kind,
  action,
  source: path.relative(process.cwd(), source).replaceAll("\\", "/"),
  sourceSha256: sourceHash,
  native: {
    width: input.width,
    height: input.height,
    fps: input.r_frame_rate,
    duration: probe.format.duration,
  },
  crop: crop ? `format=rgba,${crop}` : null,
  width,
  height,
  fps,
  frames: names.length,
  durationSeconds: names.length / fps,
  method:
    "v4 connected-green matte, narrow dark-green hair-gap key, and protected two-pixel edge refinement; premultiplied Lanczos; VP9 alpha",
  asset: {
    file: path.basename(video),
    bytes: fs.statSync(video).size,
    sha256: sha256(video),
  },
  decoded,
  perFrame,
};
fs.writeFileSync(
  path.join(output, "processing-report.json"),
  JSON.stringify(report, null, 2) + "\n",
  { flag: "wx" },
);
console.log(JSON.stringify({ ...report, perFrame: undefined }, null, 2));
