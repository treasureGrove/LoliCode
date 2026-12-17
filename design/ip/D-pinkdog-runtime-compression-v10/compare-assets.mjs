import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const [before, after, ...names] = process.argv.slice(2);
if (!before || !after || !names.length) {
  throw new Error(
    "Usage: node compare-assets.mjs BEFORE_DIR AFTER_DIR FILE [FILE ...]",
  );
}

function run(tool, args) {
  const result = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString());
  return result.stdout;
}

function describe(file) {
  const probe = JSON.parse(
    run("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      file,
    ]),
  );
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error(`No video or image stream in ${file}`);
  return {
    width: video.width,
    height: video.height,
    frames: Number(video.nb_read_frames),
    fps: video.avg_frame_rate,
    duration: Number(probe.format.duration) || null,
    alpha: extname(file) === ".webm" ? video.tags?.alpha_mode === "1" : true,
    audio: probe.streams.some((stream) => stream.codec_type === "audio"),
    codec: video.codec_name,
  };
}

function packetTiming(file) {
  if (extname(file) !== ".webm") return null;
  return createHash("sha256")
    .update(
      run("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_packets",
        "-show_entries",
        "packet=pts_time,duration_time",
        "-of",
        "csv=p=0",
        file,
      ]),
    )
    .digest("hex");
}

function decode(file, frames, display) {
  const decoder = extname(file) === ".webm" ? ["-c:v", "libvpx-vp9"] : [];
  const select = `select=${frames.map((index) => `eq(n\\,${index})`).join("+")}`;
  const scaling = display
    ? `,format=gbrap,premultiply=inplace=1:planes=7,scale=${display.join(":")}:flags=lanczos,unpremultiply=inplace=1:planes=7`
    : "";
  return run("ffmpeg", [
    "-v",
    "error",
    "-threads",
    "2",
    ...decoder,
    "-i",
    file,
    "-filter_threads",
    "2",
    "-vf",
    select + scaling,
    "-fps_mode",
    "passthrough",
    "-threads",
    "1",
    "-pix_fmt",
    "rgba",
    "-f",
    "rawvideo",
    "-",
  ]);
}

const backgrounds = [
  [249, 240, 232],
  [42, 32, 49],
];
const round = (value) => Number(value.toFixed(3));

function quality(old, compressed) {
  const tiles = backgrounds.map((bg) => ({
    bg,
    squaredError: 0,
    edges: new Uint32Array(256),
  }));
  let visible = 0;
  let alphaError = 0;
  let maxAlphaError = 0;
  let common = 0;
  let union = 0;
  for (let i = 0; i < old.length; i += 4) {
    const a = old[i + 3];
    const b = compressed[i + 3];
    if (a === 0 && b === 0) continue;
    visible++;
    const deltaA = Math.abs(a - b);
    alphaError += deltaA;
    maxAlphaError = Math.max(maxAlphaError, deltaA);
    common += a >= 128 && b >= 128 ? 1 : 0;
    union += a >= 128 || b >= 128 ? 1 : 0;
    for (const tile of tiles) {
      for (let c = 0; c < 3; c++) {
        const error = Math.abs(
          (old[i + c] * a - compressed[i + c] * b + tile.bg[c] * (b - a)) / 255,
        );
        tile.squaredError += error ** 2;
        tile.edges[Math.ceil(error)]++;
      }
    }
  }
  if (!visible || !union) throw new Error("Empty decoded art");
  return {
    alphaMeanError: round(alphaError / visible),
    alphaMaxError: maxAlphaError,
    silhouetteIoU: Number((common / union).toFixed(6)),
    composites: tiles.map(({ squaredError, edges }) => {
      const count = visible * 3;
      let cumulative = 0;
      const p99Error = edges.findIndex(
        (total) => (cumulative += total) >= count * 0.99,
      );
      return {
        psnr: squaredError
          ? round(10 * Math.log10((255 ** 2 * count) / squaredError))
          : null,
        p99Error,
      };
    }),
  };
}

function signature(file) {
  return {
    bytes: statSync(file).size,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
  };
}

const checked = names.map((file) => {
  const source = join(before, file);
  const target = join(after, file);
  const geometry = describe(source);
  const timing = packetTiming(source);
  if (
    JSON.stringify(describe(target)) !== JSON.stringify(geometry) ||
    !geometry.alpha ||
    packetTiming(target) !== timing
  ) {
    throw new Error(`Shape, timing, codec or alpha changed: ${file}`);
  }
  const frames = Array.from(
    new Set(
      Array.from({ length: 13 }, (_, i) =>
        Math.round((i * (geometry.frames - 1)) / 12),
      ),
    ),
  );
  const old = decode(source, frames);
  const compressed = decode(target, frames);
  if (
    old.length !== compressed.length ||
    old.length !== geometry.width * geometry.height * 4 * frames.length
  ) {
    throw new Error(`Wrong decoded sample size: ${file}`);
  }
  const display = geometry.width === geometry.height ? [192, 192] : [201, 134];
  return {
    file,
    geometry,
    frames,
    matchingPacketTiming: timing !== null,
    display,
    before: signature(source),
    after: signature(target),
    nativeQuality: quality(old, compressed),
    displayQuality: quality(
      decode(source, frames, display),
      decode(target, frames, display),
    ),
  };
});
console.log(JSON.stringify({ backgrounds, checked }, null, 2));
