# 缎带星图 · 应用素材

装饰图片由内置 image_gen 根据本项目已选角色稿生成，参考服装的缎带、蓝绿宝石、奶油褶边与金属挂链，不包含人物形体。独立看板娘使用用户选定的 Q 版形象，与界面装饰分开呈现。

- `ribbon-atelier.png`：背景，来自 `design/ip/D-pinkdog-ui-v1/costume-raster-v2/ribbon-atelier.png`。
- `sidebar-frame-light-9slice.svg`、`sidebar-frame-dark-9slice.svg`：当前深浅主题的矢量九宫格边框。源图为 128 × 128，四角切片与显示宽度均为 20 px，横纵比例一致；直边区只有可延伸的线条，中心不填充图片，由 CSS 绘制主题底色。
  亮色款沿用原有红缎带与香槟金边框的风格，将底色改为均匀的米白；按钮采用柔和酒红，选中态为浅暖灰红，文字使用暖棕与深酒红。顶部红色蝴蝶结放回左上角，深色款保持原有配色与装饰位置。
- `sidebar-ribbon.svg`：独立红色底部缎带，固定 140 px 宽并保持原始比例；顶部红色蝴蝶结复用 `brooch-accent.png`，固定 96 px 宽。两者不进入九宫格拉伸区域，面板宽度在 160–420 px 变化时保持原尺寸。
- `sidebar-frame.png`：旧版完整侧栏，来自 `design/ip/D-pinkdog-ui-v1/costume-raster-v3/ribbon-sidebar-refined.png`。保留原图和来源；已安装的深色资源包仍使用其原有整图及切片规则，通过临时 `data-resource-sidebar` 标记与新矢量框区分。
- `sidebar-frame-light.png`：2026-10-30 的首次亮色重绘稿，保留为设计历史；当前面板不再使用这张整图。
- `brooch-accent.png`：独立胸针，用于欢迎区与输入区，来自 `design/ip/D-pinkdog-ui-v1/costume-raster-v4/brooch-accent.png`。
- `companion.png`：用户已选的原始 Q 版看板娘，原样复制自 `design/ip/D-pinkdog-q-v1/standing.png`，SHA-256 未变；作为历史立绘及资源包 `companion` 默认识别键继续保留。当前默认动态角色与静态兜底使用下述 v4 视频和同画布海报，不覆盖这张原图。
- `companion-idle-video-v4.webm`、`companion-greeting-video-v4.webm`、`companion-feed-video-v4.webm`：当前默认的透明待机、互动回应和进食视频。三段主素材经即梦官方 2K 高清修复，下载文件的实际尺寸为 1792 × 1792；经过绿幕去除、边缘净化和统一缩放后，运行时版本为 640 × 640、24 fps。
- `companion-snack-video-v4.webm`、`companion-curious-video-v4.webm`：低频待机小动作，分别为吃一小块饼干和好奇地闻闻、歪头看人；来源为 960 × 960 视频，运行时同样为 640 × 640、24 fps。动作使用本项目角色生成，未复制其他桌宠的素材。
- `companion-video-poster-v4.webp`：与五段视频共享 1:1 画布、角色尺度和脚底位置的透明静态海报，用作清醒状态下的解码前画面、减少动态效果时的展示和小窝头像。保留粉发、棕白软垂长犬耳和同色尾巴。
- `companion-sit-video-v5.webm`、`companion-sit-poster-v5.webp`：真实 UI 边缘坐靠的独立姿势，臀部与撑手贴着界面上沿，双腿自然垂下。即梦 Seedance 2.0 VIP 生成 5 秒休息循环，原文件实际为 960 × 960；当前运行素材为 640 × 640、24 fps，视频与海报共用画布。生成提示词、原片及处理记录见 `design/ip/D-pinkdog-ui-rest-v5/`。
- `companion-lie-video-v5.webm`、`companion-lie-poster-v5.webp`：真实输入框上沿趴卧的独立横向姿势，对齐前臂、肚子和裙下支撑线。最终采用真正 4:3 首尾帧生成的 `lie-rest-seedance20-4x3-v2.mp4`，原片实际为 1112 × 834；以 `format=rgba,crop=1110:740:1:47` 只裁上下各 47 px 与两侧各 1 px 的纯绿余量，完整保留角色，再导出 768 × 512、24 fps 的 3:2 透明视频及同画布海报。首版 v1 因 3:2 输入被自动转换为 4:3 而裁掉少许两侧发梢，保留为 `rejected-framing`，没有采用。处理报告位于 `design/ip/D-pinkdog-ui-rest-v5/processed/lie-v1/`，其中 `-v1` 表示处理流水线版本，报告中的来源明确为 v2。本轮 v5 未做即梦官方高清修复。
- `companion-lie-attentive-video-v6.webm`、`companion-sit-fidget-video-v6.webm`：趴在输入框上时的回应，以及坐靠约 12 秒后的摆脚、哈欠。每次停靠对应动作至多播放一次，随后恢复 v5 循环。使用相同姿势画布和海报。即梦首尾帧、去绿幕和贴边检查记录见 `design/ip/D-pinkdog-ui-reactions-v6/`。
- `companion-stretch-video-v7.webm`、`companion-shake-video-v7.webm`、`companion-drowsy-video-v7.webm`：伸懒腰、抖耳朵、困倦点头，加入站立待机动作轮换。`companion-trot-video-v7.webm` 仅在自主走动时使用。四段共用站姿画布与海报，以 VP9 Alpha、400 × 400、24 fps 打包；提示词、扣绿及对齐记录见 `design/ip/D-pinkdog-ambient-v7/`。
- `companion-sleep-poster-v8.webp`、`companion-sit-sleep-poster-v8.webp`、`companion-lie-sleep-poster-v8.webp`：分别对应站立、坐靠、趴卧时的闭眼睡姿。三张透明素材保留各自的显示尺寸和支撑点，见 `design/ip/D-pinkdog-sleep-v8/`。
- `companion-giggle-video-v9.webm`、`companion-ribbon-video-v9.webm`、`companion-heart-video-v9.webm`、`companion-wake-video-v9.webm`、`companion-dream-tail-video-v9.webm`：新增偷笑、理领结、摸头比心、揉眼醒来和趴姿摇尾巴。四段站姿共用 400 × 400 画布，趴姿为 480 × 320。原片、提示词和贴边对齐记录见 `design/ip/D-pinkdog-gesture-v9/`。
- `companion-rig-v1.webp`：已退役的完整透明立绘，1215 × 1295，无损 WebP。按照用户纠正将尾巴主毛色改为可可棕、尾尖改为奶油白，与犬耳配色一致。来自 `design/ip/D-pinkdog-rig-v1/tail-matched-source.png`，保留为设计历史；当前默认角色不再加载网格形变立绘。
- `companion-eyes-closed-v1.webp`：已退役的同尺寸、同坐标透明闭眼覆盖层。源稿、遮罩提取脚本、检查合成图与实际像素范围见 `design/ip/D-pinkdog-rig-v1/prepare-assets.mjs` 和 `asset-report.json`；当前默认角色不再加载该覆盖层。
- `companion-motion-v2.webp`：已退役的 30 帧透明动作图集，6 列 × 5 行，每格 256 × 256。旧待机、进食、摸头、睡眠与悬空姿态，以及原始提示词、归一化和稳定性报告在 `design/ip/D-pinkdog-motion-v2/` 保留为设计历史；当前默认宠物不再加载或播放该图集。
- `companion-motion-v1.webp`：首版动作图集与 `design/ip/D-pinkdog-motion-v1/` 作为设计历史保留，当前默认宠物不再引用。

素材的绘制方式、完整提示词、来源设计路径和 SHA-256 保存在同目录 `provenance.json`；以上 `design/ip` 路径指本地设计过程。CSS 使用本地资源引用，Vite 会把使用中的图片与矢量框打包进应用。边框四角固定，只有无花纹的直边延伸；蝴蝶结与底部缎带分别定位并保持比例。柔和、简洁和高对比模式会隐藏相应装饰层，所有装饰层均不接收鼠标操作。

看板娘以应用窗口内的悬浮宠物呈现，角色绘制区域为 192 × 192 px，1:1 素材中角色约占九成高度，保留必要的透明边缘。拖动角色可调整位置，点击可摸头；脚边常驻圆形鱼干挂件，可点击或拖到角色身上投喂，冷却期间显示细进度环与秒数。靠近、键盘聚焦或触屏使用时显示两侧的休息／小窝入口。小窝面板用角色头像、当前状态、饱食与心情条和好感数值呈现养成状态，并依据实际面板尺寸选择上方或侧面位置，约束于窗口范围内。5 分钟无互动会自动休息。

`CompanionVideoActor` 的基础与互动使用五段本地透明视频：基础待机循环，首次展示和摸头播放互动回应，投喂播放进食；停靠时切换独立的 v5 坐靠或趴卧姿势。内置视频的父层反应时间为 5.2 秒，单次动作以视频 `ended` 为完成依据，父层提前恢复待机也不会截断尚未结束的回应或进食；重复摸头可以从头复播，好感仍遵守原有冷却，冷却期间再次点鱼干只提示等待。隐藏窗口时暂停视频和播放看门狗，恢复后继续。

每 35–60 秒检查一次待机小动作，仅在应用可见、角色清醒、没有拖拽或互动回应，且距上次交互至少 20 秒时触发。各动作轮换播放，单次播放结束后回到基础待机。用户摸头、投喂、拖动和休息优先；隐藏窗口和减少动态效果设置下不会启动新小动作。睡着时使用闭眼素材，配合呼吸和浮动的 Zzz；开启减少动态效果时只保留静态睡姿。

WebM 通过普通 Vite 资源引用打包为本地 `self` 媒体 URL，海报与原资源包识别图通过 `?inline` 嵌入渲染器。沿用现有 CSP，无需增加媒体或数据 URL 权限；运行时不依赖网络、外部账号或浏览器站点权限。解码前、视频失败及系统减少动态效果设置下显示同画布海报；待机小动作失败时可回到仍可播放的基础待机。资源包覆盖原角色时，直接显示资源包自己的图片，不加载内置视频，原有摸头 1.8 秒、进食 3.2 秒的反馈时间保持不变。

当前默认角色使用预生成视频，没有 Cubism / Live2D SDK、`.moc3` 或模型绑定文件。`CompanionRig`、`CompanionActor`、闭眼图与旧图集保留为历史代码和素材，不参与当前默认角色播放。`design/ip/D-pinkdog-rig-v1/turnaround.png` 是尾色统一后的正面、侧面与背面设计参考；不可见服饰细节为推导设计，不是运行时模型。旧网格素材的生成记录仍保存在同目录 `prompts.json`；v4 提示词与处理过程保存在 `design/ip/D-pinkdog-video-v4/`，v5 UI 坐卧见 `design/ip/D-pinkdog-ui-rest-v5/`。

v5 已接入真实工作台边缘停靠。拖动角色，使脚底靠近有效上沿 52 px 以内时显示轻提示，松手后在可见、足够宽且上方有空间的消息气泡和欢迎任务卡上坐下，在输入框外壳上沿趴下。停靠点按实际 DOM 几何对齐，并随滚动、窗口尺寸、侧栏与预览分栏布局变化跟随；目标移除、隐藏、被其他面板遮挡或切换会话后安全起身。系统消息、执行过程及包含代码的消息不作为停靠表面。

拖走、摸头、投喂或方向键移动会先离开停靠姿势，再恢复原有交互。停靠时只有接触线上方的身体保留拖动命中区域，垂在边缘下方的双腿、发梢和透明画布不挡输入、点击或选中文字。停靠不写入跨会话锚点，只保存安全的站姿位置。自定义资源包不启用内置角色的坐卧姿势；减少动态效果时仍保留对齐位置，显示该姿势的静态海报。

v7 让内置小狗在工作台空闲约 75 秒后，自行小跑到附近可用的输入框、卡片或消息上沿休息。没有合适边沿时，它会走几步就地休息。正在输入、有弹窗或启用减少动态效果时不会出发；拖动、摸头或投喂时可立即接管。自主走动不会改写手动放置的位置。趴姿的显示画布校准为 201 × 134 px，使头部与 192 × 192 px 的站姿、坐姿保持相近大小，同时保留原有前臂贴边位置。

位置与养成状态保存于本机 `lolicode.companion.v1`，窗口变小时会约束回可见范围，面板可恢复初始位置；跨页面导航及项目侧栏折叠不会卸载宠物。收起后不显示悬浮召回按钮，可从外观设置恢复显示。显隐偏好仍与装饰模式独立。悬浮层仅角色、工具条和展开的面板接收鼠标操作，周围透明区域可直接操作工作台。

v6、v7、v9 的 11 段运行时视频已从抠绿母版重新编码，保留各自尺寸、逐帧时间戳和透明通道。压缩前后逐段核对结果、体积及校验值见 `design/ip/D-pinkdog-runtime-compression-v10/compression-report.json`。

## macOS 透明视频

macOS 的 WKWebView 使用同名的 `.macos.mov`（HEVC with alpha），避免系统 WebKit 解码 VP9 WebM 时丢失透明通道。Windows 和 Linux 继续使用原始 WebM。Vite 根据 `TAURI_ENV_PLATFORM`（未指定时使用构建机器平台）自动选择 `companionVideoSources.macos.ts`，不需要用户设置。尚未在 macOS 转码为 `.macos.mov` 的 v6/v7/v9 扩展动作在 `companionVideoSources.macos.ts` 中导出为 `undefined`，自动回退到已有透明动作而不引入裸 WebM。

这些素材由对应 WebM 经 libvpx-vp9 解码为原始 BGRA 透明帧，再由 Swift AVAssetWriter 的 `hevcWithAlpha` 编码，保留原尺寸、帧率和时长。避免使用 ProRes 中间文件：其容器可报告包含透明通道，但 macOS 解码时可能把它视为全不透明。生成脚本逐帧检查最终 HEVC 解码后的像素，确保每帧都有透明背景和可见角色，不能仅凭透明通道标记判定成功。重新生成需在 macOS 安装 Swift 命令行工具和支持 libvpx-vp9 的 ffmpeg，然后运行 `python3 scripts/build/prepare-companion-macos.py`；正常打包直接使用已提交素材，无需转码工具。

角色周围的休息和小窝按钮在指针离开后延迟 1 秒收起，指针返回时取消待收起计时；键盘焦点和已打开的小窝继续保留操作入口。
