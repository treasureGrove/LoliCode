import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pngModule from "../../../node_modules/.pnpm/pngjs@5.0.0/node_modules/pngjs/lib/png.js";
import { keyFrame, run } from "../D-pinkdog-video-v1/import-green-video.mjs";
import { refineMatte } from "../D-pinkdog-video-v4/refine-matte.mjs";

const { PNG } = pngModule;
const fps = 24;
const directory = path.dirname(fileURLToPath(import.meta.url));
const assets = path.resolve(directory, "../../../src/assets/atelier");
const presets = {
  stand: {
    dimensions: [400, 400],
    awake: "companion-video-poster-v4.webp",
    asleep: "companion-sleep-poster-v8.webp",
    support: {
      x: [
        [0.4275, 0.49],
        [0.5, 0.56],
      ],
      y: [0.75, 1],
      line: 0.958,
    },
    eyes: {
      x: [
        [0.3775, 0.4825],
        [0.5025, 0.605],
      ],
      y: [0.2725, 0.4025],
    },
  },
  sit: {
    dimensions: [400, 400],
    awake: "companion-sit-poster-v5.webp",
    asleep: "companion-sit-sleep-poster-v8.webp",
    support: {
      x: [
        [0.25, 0.43],
        [0.61, 0.76],
      ],
      y: [0.57, 0.79],
      line: 0.738,
    },
  },
  lie: {
    dimensions: [480, 320],
    awake: "companion-lie-poster-v5.webp",
    asleep: "companion-lie-sleep-poster-v8.webp",
    support: {
      x: [
        [0.189, 0.479],
        [0.664, 0.784],
      ],
      y: [0.66, 0.85],
      line: 0.8,
    },
  },
};
const [action, kind, ffmpeg, sourceArgument, outputArgument, ...flags] =
  process.argv.slice(2);

function usage() {
  throw new Error(
    "Usage: node process-gesture-video.mjs ACTION stand|sit|lie FFMPEG SOURCE NEW_OUTPUT_DIRECTORY [--first=awake|asleep] [--last=awake|asleep] [--from-frame=N] [--through-frame=N] [--repair-top]",
  );
}

const preset = presets[kind];
if (
  !/^[a-z][a-z0-9]+(?:-[a-z0-9]+)*$/.test(action ?? "") ||
  !preset ||
  !ffmpeg ||
  !sourceArgument ||
  !outputArgument
) {
  usage();
}
const options = {
  first: action === "wake" ? "asleep" : "awake",
  last: "awake",
  fromFrame: 0,
  throughFrame: null,
  repairTop: false,
};
for (const flag of flags) {
  if (flag === "--repair-top") {
    options.repairTop = true;
    continue;
  }
  const match = /^--(first|last)=(awake|asleep)$/.exec(flag);
  if (match) {
    options[match[1]] = match[2];
    continue;
  }
  const frame = /^--(from|through)-frame=(\d{1,3})$/.exec(flag);
  if (!frame) usage();
  options[`${frame[1]}Frame`] = Number(frame[2]);
}
if (options.throughFrame !== null && options.throughFrame < options.fromFrame)
  usage();
const source = path.resolve(sourceArgument);
const output = path.resolve(outputArgument);
const ffprobe = path.join(
  path.dirname(ffmpeg),
  process.platform === "win32" ? "ffprobe.exe" : "ffprobe",
);
const hash = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const inputHash = hash(source);
const ff = (...args) =>
  run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-n", ...args]);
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
    `The ${kind} source must be ${kind === "lie" ? "4:3" : "1:1"}.`,
  );
}
if (
  !input.width ||
  !input.height ||
  Math.max(input.width, input.height) > 4096 ||
  Number(probe.format.duration) > 16.1
) {
  throw new Error(
    "Unexpected native size or duration; review the source and model settings.",
  );
}
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(output);
const [width, height] = preset.dimensions;
// The 4:3 prone input carries green letterbox that must match the existing 3:2 runtime pose.
const sourceWidth =
  kind === "lie" ? input.width - (input.width % 6) : input.width;
const sourceHeight = kind === "lie" ? (sourceWidth * 2) / 3 : input.height;
const crop =
  kind === "lie"
    ? `crop=${sourceWidth}:${sourceHeight}:${Math.floor((input.width - sourceWidth) / 2)}:${Math.floor((input.height - sourceHeight) / 2)}`
    : null;
const trim =
  options.fromFrame || options.throughFrame !== null
    ? `trim=start_frame=${options.fromFrame}${options.throughFrame === null ? "" : `:end_frame=${options.throughFrame + 1}`}`
    : null;
const sourceFilter = [
  "format=rgba",
  crop,
  `fps=${fps}`,
  trim,
  trim && "setpts=PTS-STARTPTS",
]
  .filter(Boolean)
  .join(",");
const bytesPerFrame = sourceWidth * sourceHeight * 4;
const sourceRaw = path.join(output, "source.rgba");
const alphaRaw = path.join(output, "alpha.rgba");
const video = path.join(output, `companion-${action}-video-v9.webm`);
const readPng = (file) => PNG.sync.read(fs.readFileSync(file));
const writePng = (file, png) =>
  fs.writeFileSync(file, PNG.sync.write(png), { flag: "wx" });
const scale = `format=gbrap,premultiply=inplace=1:planes=7,scale=${width}:${height}:flags=lanczos,unpremultiply=inplace=1:planes=7`;
const allFrames = {
  minimumMarginPixels: Infinity,
  residualGreenPixelsCleared: 0,
  protectedChanges: 0,
  topRepairs: 0,
};
let frames;

try {
  ff(
    "-i",
    source,
    "-map",
    "0:v:0",
    "-vf",
    sourceFilter,
    "-c:v",
    "rawvideo",
    "-threads",
    "1",
    "-pix_fmt",
    "rgba",
    "-f",
    "rawvideo",
    sourceRaw,
  );
  frames = fs.statSync(sourceRaw).size / bytesPerFrame;
  if (!Number.isInteger(frames) || frames < 12 || frames > 386) {
    throw new Error(`Invalid source frame count after selection: ${frames}`);
  }
  const raw = new PNG({ width: sourceWidth, height: sourceHeight });
  const sourceFd = fs.openSync(sourceRaw, "r");
  let alphaFd;
  try {
    alphaFd = fs.openSync(alphaRaw, "wx");
    for (let frame = 0; frame < frames; frame++) {
      let offset = 0;
      while (offset < bytesPerFrame) {
        const read = fs.readSync(
          sourceFd,
          raw.data,
          offset,
          bytesPerFrame - offset,
        );
        if (!read) throw new Error("The source ended during a frame.");
        offset += read;
      }
      const { png: keyed, metrics: key } = keyFrame(raw, {
        clearStrongConnectedGreen: true,
      });
      allFrames.residualGreenPixelsCleared += clearHairGaps(keyed, raw);
      const { png, metrics: refinement } = refineMatte(keyed, raw, 0.35);
      if (
        key.protectedTealChanged ||
        refinement.coreChanged ||
        refinement.coreTealChanged
      ) {
        throw new Error(`Protected character color changed in frame ${frame}.`);
      }
      const box = key.boundsInclusive;
      if (!box) throw new Error(`The silhouette vanished at frame ${frame}.`);
      const sideMargin = Math.min(
        box.left,
        png.width - 1 - box.right,
        png.height - 1 - box.bottom,
      );
      allFrames.minimumMarginPixels = Math.min(
        allFrames.minimumMarginPixels,
        sideMargin,
        box.top,
      );
      if (sideMargin < 2 || (box.top < 2 && !options.repairTop)) {
        writePng(path.join(output, `review-border-${frame}.png`), png);
        throw new Error(
          `The subject touches the edge in frame ${frame} (native/cropped source). See review-border-${frame}.png before accepting or repairing.`,
        );
      }
      if (options.repairTop && box.top < 24) {
        if (box.top < 2) allFrames.topRepairs++;
        repairShallowTop(png, box.top);
      }
      for (let written = 0; written < png.data.length; ) {
        const count = fs.writeSync(
          alphaFd,
          png.data,
          written,
          png.data.length - written,
        );
        if (!count)
          throw new Error("Not enough storage to write the alpha frame.");
        written += count;
      }
    }
  } finally {
    if (alphaFd !== undefined) fs.closeSync(alphaFd);
    fs.closeSync(sourceFd);
  }
  ff(
    "-f",
    "rawvideo",
    "-pixel_format",
    "rgba",
    "-video_size",
    `${sourceWidth}x${sourceHeight}`,
    "-framerate",
    String(fps),
    "-i",
    alphaRaw,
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
} finally {
  for (const file of [sourceRaw, alphaRaw])
    if (fs.existsSync(file)) fs.unlinkSync(file);
}

function clearHairGaps(keyed, raw) {
  let removed = 0;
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
    removed++;
  }
  return removed;
}

function repairShallowTop(png, top) {
  // Optional repair for a tiny ear-tip contact, never a substitute for missing hair/limbs.
  const height = 72;
  const strength = 12 * (1 - top / 24);
  const stride = png.width * 4;
  const original = Buffer.from(png.data.subarray(0, stride * height));
  for (let y = 0; y < height; y++) {
    const sy = y - strength * (1 - y / height) ** 2;
    const row = Math.round(sy);
    const start = y * stride;
    if (row < 0) {
      png.data.fill(0, start, start + stride);
      continue;
    }
    original.copy(png.data, start, row * stride, (row + 1) * stride);
    if (sy < 7) {
      const fade = Math.max(0, sy / 7);
      for (let i = start + 3; i < start + stride; i += 4)
        png.data[i] = Math.round(png.data[i] * fade);
    }
  }
}

const referenceNames = [preset[options.first], preset[options.last]];
const references = referenceNames.map((reference, i) => {
  const file = path.join(output, `reference-${i}.png`);
  ff(
    "-i",
    path.join(assets, reference),
    "-vf",
    `${scale},format=rgba`,
    "-frames:v",
    "1",
    file,
  );
  return readPng(file);
});
const samples = [
  ...new Set(
    [0, 6, 12, 24, 36, 48, 60, 72, 84, 96, frames - 1].filter(
      (n) => n < frames,
    ),
  ),
].sort((a, b) => a - b);
ff(
  "-c:v",
  "libvpx-vp9",
  "-i",
  video,
  "-vf",
  `select=${samples.map((frame) => `eq(n\\,${frame})`).join("+")}`,
  "-fps_mode",
  "passthrough",
  path.join(output, "sample-%02d.png"),
);
const pixels = samples.map((frame, index) => ({
  frame,
  png: readPng(
    path.join(output, `sample-${String(index + 1).padStart(2, "0")}.png`),
  ),
}));
const expectedSupport = references.map(supportRows);
const expectedIris = references.map(irisDistance);
const decoded = pixels.map(({ frame, png }) => {
  let transparent = 0,
    opaqueGreen = 0,
    union = 0,
    intersection = 0;
  const endpoint = frame === frames - 1 ? 1 : 0;
  const ref = references[endpoint];
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i],
      g = png.data[i + 1],
      b = png.data[i + 2],
      a = png.data[i + 3];
    if (a < 8) transparent++;
    if (a >= 200 && g >= 65 && g >= Math.max(r, b) + 40) opaqueGreen++;
    if (a >= 128 || ref.data[i + 3] >= 128) union++;
    if (a >= 128 && ref.data[i + 3] >= 128) intersection++;
  }
  const transparentFraction = transparent / (width * height);
  if (
    png.width !== width ||
    png.height !== height ||
    !(transparentFraction > 0.1 && transparentFraction < 0.9)
  ) {
    throw new Error(
      `Decoded WebM failed the alpha or canvas check at frame ${frame}.`,
    );
  }
  return {
    frame,
    timeSeconds: frame / fps,
    transparentFraction,
    opaqueGreenPixels: opaqueGreen,
    silhouetteIoU: intersection / union,
    supportRows: supportRows(png),
    irisSeparation: irisDistance(png),
  };
});

function supportRows(png) {
  const { x, y } = preset.support;
  return x.map(([left, right]) => {
    const rows = [];
    for (
      let xx = Math.round(left * width);
      xx < Math.round(right * width);
      xx++
    ) {
      for (
        let yy = Math.ceil(y[1] * height) - 1;
        yy >= Math.floor(y[0] * height);
        yy--
      ) {
        if (png.data[(yy * width + xx) * 4 + 3] >= 128) {
          rows.push(yy);
          break;
        }
      }
    }
    rows.sort((a, b) => a - b);
    return rows[Math.floor(rows.length * 0.75)] ?? null;
  });
}

function irisDistance(png) {
  if (!preset.eyes) return null;
  const { x, y } = preset.eyes;
  const points = x.map(([left, right]) => {
    let sx = 0,
      sy = 0,
      count = 0;
    for (
      let yy = Math.round(y[0] * height);
      yy < Math.round(y[1] * height);
      yy++
    ) {
      for (
        let xx = Math.round(left * width);
        xx < Math.round(right * width);
        xx++
      ) {
        const i = (yy * width + xx) * 4;
        const r = png.data[i],
          g = png.data[i + 1],
          b = png.data[i + 2];
        if (png.data[i + 3] < 248 || b < g || g - r < 12 || b - r < 25)
          continue;
        sx += xx;
        sy += yy;
        count++;
      }
    }
    return count > 20 ? [sx / count, sy / count] : null;
  });
  return points.every(Boolean)
    ? Math.hypot(points[1][0] - points[0][0], points[1][1] - points[0][1])
    : null;
}

const warnings = [];
for (const [i, end] of [decoded[0], decoded.at(-1)].entries()) {
  const label = i ? "Last" : "First";
  if (end.silhouetteIoU < 0.94)
    warnings.push(
      `${label} frame silhouette fit below 94%; inspect the reference comparison.`,
    );
  if (
    end.supportRows.some(
      (row, j) =>
        row === null || Math.abs(row - expectedSupport[i][j]) > height * 0.0125,
    )
  ) {
    warnings.push(
      `${label} frame moved a contact band by more than 1.25% of the image height.`,
    );
  }
  if (
    expectedIris[i] !== null &&
    (end.irisSeparation === null ||
      Math.abs(end.irisSeparation - expectedIris[i]) > width * 0.0125)
  ) {
    warnings.push(
      `${label} frame pupil scale differs from the reference; compare visually.`,
    );
  }
}
if (decoded.some(({ opaqueGreenPixels }) => opaqueGreenPixels > 20))
  warnings.push(
    "More than 20 strong green pixels in a sampled output frame; inspect edges.",
  );

function writeFitSheet() {
  const columns = 5;
  const cellWidth = 196;
  const cellHeight = Math.round((height * cellWidth) / width);
  const gap = 5;
  const cells = [references[0], ...pixels.map(({ png }) => png), references[1]];
  const rows = Math.ceil(cells.length / columns);
  const sheet = new PNG({
    width: columns * cellWidth + gap * (columns + 1),
    height: rows * 2 * cellHeight + gap * (rows * 2 + 1),
  });
  sheet.data.fill(125);
  for (let i = 3; i < sheet.data.length; i += 4) sheet.data[i] = 255;
  for (const [n, image] of cells.entries()) {
    const x0 = gap + (n % columns) * (cellWidth + gap);
    const y0 = gap + Math.floor(n / columns) * 2 * (cellHeight + gap);
    for (const [theme, background] of [
      [242, 234, 240],
      [40, 31, 42],
    ].entries()) {
      for (let y = 0; y < cellHeight; y++) {
        const sy = Math.floor((y * height) / cellHeight);
        const base =
          y === Math.round(preset.support.line * cellHeight)
            ? [177, 133, 157]
            : background;
        for (let x = 0; x < cellWidth; x++) {
          const sx = Math.floor((x * width) / cellWidth);
          const source = (sy * width + sx) * 4;
          const dest =
            ((y0 + theme * (cellHeight + gap) + y) * sheet.width + x0 + x) * 4;
          const alpha = image.data[source + 3] / 255;
          for (let c = 0; c < 3; c++)
            sheet.data[dest + c] = Math.round(
              image.data[source + c] * alpha + base[c] * (1 - alpha),
            );
        }
      }
    }
  }
  writePng(path.join(output, "fit-light-dark.png"), sheet);
}
writeFitSheet();

if (hash(source) !== inputHash)
  throw new Error("Source changed during processing.");
const report = {
  action,
  kind,
  source: path.relative(process.cwd(), source).replaceAll("\\", "/"),
  sourceSha256: inputHash,
  native: {
    width: input.width,
    height: input.height,
    fps: input.r_frame_rate,
    duration: probe.format.duration,
  },
  crop,
  width,
  height,
  fps,
  frames,
  durationSeconds: frames / fps,
  frameSelection: options,
  audio: false,
  allFrames,
  references: referenceNames.map((file, i) => ({
    file,
    supportRows: expectedSupport[i],
    irisSeparation: expectedIris[i],
  })),
  asset: {
    file: path.basename(video),
    bytes: fs.statSync(video).size,
    sha256: hash(video),
  },
  warnings,
  decoded,
};
fs.writeFileSync(
  path.join(output, "processing-report.json"),
  JSON.stringify(report, null, 2) + "\n",
  { flag: "wx" },
);
console.log(
  JSON.stringify({ ...report, decoded: [decoded[0], decoded.at(-1)] }, null, 2),
);
