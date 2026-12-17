import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../D-pinkdog-video-v1/import-green-video.mjs";

const base = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.resolve(base, "../../../src/assets/atelier");
const labels = {
  giggle: "捂嘴偷笑",
  ribbon: "理理领结",
  heart: "开心比心",
  wake: "揉眼醒来",
  "dream-tail": "梦里摇尾巴",
};
const [ffmpeg, font, output, ...requested] = process.argv.slice(2);
const actions = requested.length ? requested : Object.keys(labels);
if (!ffmpeg || !font || !output || actions.some((action) => !labels[action])) {
  throw new Error(
    "Usage: node render-action-preview.mjs FFMPEG CJK_FONT OUTPUT_MP4 [ACTION ...]",
  );
}

const out = path.resolve(output);
if (fs.existsSync(out)) throw new Error("Choose a new MP4 path.");
const files = actions.map((action) =>
  path.join(runtime, `companion-${action}-video-v9.webm`),
);
const ffprobe = path.join(
  path.dirname(ffmpeg),
  process.platform === "win32" ? "ffprobe.exe" : "ffprobe",
);
const time = Math.max(
  ...files.map((file) =>
    Number(
      run(ffprobe, [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=nokey=1:noprint_wrappers=1",
        file,
      ]).trim(),
    ),
  ),
);
if (!Number.isFinite(time)) throw new Error("Could not read the clip lengths.");

function filterPath(file) {
  return path
    .resolve(file)
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, "$1\\:");
}
const escapedFont = filterPath(font);
const panels = actions.map((action, i) => {
  const dark = i % 2;
  const color = dark ? "0x2c2231" : "0xf6ecf2";
  const ink = dark ? "0xe5cfdd" : "0x673951";
  const stand = action !== "dream-tail";
  const size = stand ? "192:192" : "201:134";
  const top = stand ? 18 : 95;
  return [
    `color=c=${color}:s=226x246:r=24:d=${time}[b${i}]`,
    `[${i}:v]scale=${size}:flags=lanczos[a${i}]`,
    `[b${i}][a${i}]overlay=(W-w)/2:${top}:eof_action=repeat,drawtext=fontfile='${escapedFont}':text='${labels[action]}':fontsize=15:fontcolor=${ink}:x=(w-tw)/2:y=222[p${i}]`,
  ].join(";");
});
const assembled =
  actions.length === 1
    ? "[p0]null[preview]"
    : `${actions.map((_, i) => `[p${i}]`).join("")}hstack=inputs=${actions.length}[preview]`;
run(ffmpeg, [
  "-hide_banner",
  "-loglevel",
  "error",
  "-n",
  ...files.flatMap((file) => ["-c:v", "libvpx-vp9", "-i", file]),
  "-filter_complex",
  [...panels, assembled].join(";"),
  "-map",
  "[preview]",
  "-an",
  "-c:v",
  "libx264",
  "-crf",
  "19",
  "-pix_fmt",
  "yuv420p",
  "-movflags",
  "+faststart",
  out,
]);
