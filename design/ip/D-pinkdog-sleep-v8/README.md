# 看板娘 · v8 闭眼睡姿

用已有角色素材挑出真正闭眼、嘴角放松的三帧，保留角色原有画布、色彩和边沿接触位置：

| 姿势     | 来源                            | 从 0 开始的帧号 | 应用内尺寸 |
| -------- | ------------------------------- | --------------: | ---------- |
| 站立打盹 | v7 困倦点头，抠绿后、视频编码前 |              72 | 192 × 192  |
| 坐靠睡着 | v5 坐靠循环，解码保留 alpha     |              30 | 192 × 192  |
| 趴卧睡着 | v5 趴卧循环，解码保留 alpha     |              42 | 201 × 134  |

`awake-and-sleep.png` 上排为清醒、下排为闭眼，按实际显示尺寸排列。横线对应原有的支撑位置。同姿势清醒与睡眠的最下方实心像素相差不超过源画布的一行。透明 WebP 不依赖视频解码，减少动态效果模式也能显示闭眼表情。

在仓库根目录用同一 FFmpeg 构建复现（命令以 PowerShell 为例，两个输出目录应尚不存在）：

```powershell
$ff = (Get-Command ffmpeg).Source
node design/ip/D-pinkdog-ambient-v7/process-idle-video.mjs drowsy $ff design/ip/D-pinkdog-ambient-v7/source-videos/drowsy-seedance20-square.mp4 tmp/sleep-v8-drowsy
node design/ip/D-pinkdog-sleep-v8/prepare-sleep-posters.mjs $ff tmp/sleep-v8-drowsy tmp/sleep-v8-posters
```

`asset-report.json` 记录来源、尺寸、透明像素比例和 SHA-256。用 FFmpeg 9.0.1 本地复建的三个文件与发布素材逐字节一致。

工作台中，手动点「休息」、原地小憩以及长时间空闲睡着共用这三张闭眼图。呼吸以脚底或停靠支撑线为中心，每 4 秒轻微起伏一次，Zzz 错开时间浮动。实测摸头后原尺寸切回回应动画；开启系统减少动态效果时仍闭眼，呼吸和 Zzz 保持静止。
