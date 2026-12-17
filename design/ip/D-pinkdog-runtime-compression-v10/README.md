# 看板娘运行素材压缩

只重新编码工作台实际使用的较大 VP9 Alpha 动画。优先从已有抠绿母版重新编码，保持原来的画幅、裁剪、帧率、帧数、逐帧时间戳和透明通道。原始即梦下载与睡眠海报继续作为素材来源。已压过的 v4、v5 基础循环不重复编码。

`compression-report.json` 记录每个正式素材压缩前后的体积和 SHA-256、画幅、帧率、帧数和质量测量。比较程序用 libvpx 解码 13 个等间距帧并校验完整时间戳，分别在原始尺寸与工作台显示尺寸上叠浅底／深底；只在有画面的像素上统计误差，并检查透明轮廓重合。

重现时，先用各版设计目录中的处理脚本重建抠绿母版。沿用原裁剪和缩放，只替换 VP9 的 CRF、CPU 档位与线程数，实际设置见报告。新旧 WebM 保持 `yuva420p`、24 fps、`-b:v 0 -auto-alt-ref 0 -deadline good -row-mt 1`，无音频。可对保留的压缩前文件和当前资产复验：

```powershell
node design/ip/D-pinkdog-runtime-compression-v10/compare-assets.mjs tmp/companion-compress/before src/assets/atelier companion-stretch-video-v7.webm
```
