# v9 透明视频处理

在仓库根目录运行。将即梦原片保存到本目录的 `source-videos/`，并为每次处理选择一个尚不存在的输出目录：

```powershell
$ff = (Get-Command ffmpeg).Source
$design = "design/ip/D-pinkdog-gesture-v9"
foreach ($action in @("giggle", "ribbon", "heart", "wake", "dream-tail")) {
  $pose = if ($action -eq "dream-tail") { "lie" } else { "stand" }
  node "$design/process-gesture-video.mjs" $action $pose $ff "$design/source-videos/$action-seedance20.mp4" "tmp/gesture-v9/$action"
  if ($LASTEXITCODE -ne 0) { throw "Review failed for $action." }
}
```

动作使用同一姿势的清醒图核对首尾；`wake` 默认以 v8 闭眼图核对开场、以清醒图核对结尾。可以通过 `--first=awake|asleep`、`--last=awake|asleep` 改参考图。若需要按导出的 24 fps 帧号裁去前后缓冲，用 `--from-frame=N` 和 `--through-frame=N`，从零开始、包含末帧。

站姿视频保持 1:1，输出为 400 × 400；趴姿输入 4:3，按 v5 的同一比例去除上下的绿色余量，输出为 480 × 320 的 3:2。两种画幅均使用 24 fps、无声的 VP9 Alpha，保持原有的脚底或前臂接触位置。

每段输出包含 `fit-light-dark.png` 和 `processing-report.json`。前者首末含有参考图，其余依时间排列采样，横线是接触基准；后者记录透明度、绿色残留、首尾轮廓重合度和接触位置。先检查姿势、完整画幅和动作本身，再将 WebM 放到 `src/assets/atelier`。

前景触到边缘时，脚本会停下来并保存问题帧。确认只是少量耳尖碰到上边缘时，才用新输出目录加 `--repair-top` 重跑；这只调整顶部少量像素，不能恢复源片缺失的肢体或道具。

揉眼动作的原片首帧由 v8 站立睡姿等比放大后与纯绿合成：

```powershell
$wakeFilter = '[1:v]format=gbrap,premultiply=inplace=1:planes=7,scale=960:960:flags=lanczos,unpremultiply=inplace=1:planes=7,format=rgba[p];[0:v][p]overlay=format=rgb,format=rgb24'
ffmpeg -hide_banner -loglevel error -n -f lavfi -i 'color=c=0x00ff00:s=960x960,format=rgb24' -i 'src/assets/atelier/companion-sleep-poster-v8.webp' -filter_complex $wakeFilter -frames:v 1 "$design/first-frame-wake-green-square.png"
```

发布素材后，用这些素材在浅色、深色上并排导出动作预览：

```powershell
node "$design/render-action-preview.mjs" $ff "$env:WINDIR/Fonts/msyh.ttc" "$design/evidence/gesture-v9-preview.mp4"
```
