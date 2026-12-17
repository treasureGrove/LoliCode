# 远程协助信令

信令服务转发每次协助会话的加密 WebRTC 握手。两个客户端先通过 ICE 寻找直连路径，配置 coturn 后可以在直连失败时使用 TURN 中转。TURN 与信令各自运行。屏幕数据走 WebRTC。

## 发起一次协助

被控电脑和 Android 平板分别打开 LoliCode 应用。

- **账号设备**。两端登录同一个 LoliCode 账号后自动登记。平板在工作台或「设备 → 远程桌面」查看在线电脑并点击「连接」。电脑收到提醒后，在「LoliCode 秘书」下方的「远程桌面」页面确认请求。
- **邀请码**。被控端切换到「邀请码」，填入信令服务器地址，选择「共享本机桌面」并生成邀请。如果信令服务要求共享端令牌，在此处填入。协助方可以在电脑上选择「协助另一台电脑」，或在 Android Debug 包打开「设备 → 远程桌面 → 邀请码测试」，输入相同地址和邀请码。

被控端在系统选择器中选择要分享的画面。连接后，两端可查看实际路径是点对点直连还是 TURN 中转。

要允许对方操作，在 Windows 单显示器上共享完整屏幕，点击「允许键鼠控制」并确认本机弹窗。平板可以直接触控或把屏幕用作触控板，发送点按、滚动和基础按键。两端更新后，平板还可发送左键拖拽和输入法文字。授权最多 20 分钟。按本机 `Ctrl+Shift+F11` 可撤销键鼠授权，点击「结束会话」可停止画面和键鼠。

退出远程桌面页会结束当前会话。账号保持登录且电脑应用仍在运行时，设备会继续出现在同账号设备列表。退出账号后停止接收请求。重新连接时发起新请求或生成新邀请码。

## 系统声音、图片与文件

两端都更新后，在已经授予控制权限的会话中使用以下功能。旧版客户端继续使用原有视频和输入通道。

- Android 的「操作」菜单中可开启「电脑声音」。默认关闭。Windows 使用 WASAPI 回环采集开启时的默认播放设备，不读取麦克风。若切换播放设备后没有声音，请重新开关。按键鼠授权撤销快捷键也会停止声音。
- 从「剪贴板」面板收发文字或图片。每次操作都由用户触发。文字上限 12 KiB，图片按 PNG 传输，每边不超过 8192 像素，总像素不超过 16,777,216。接收图片会替换本机剪贴板。
- 同一面板可收发单个非空文件。文件和图片的单次传输上限均为 32 MiB。Windows 本机需选择发出的文件或确认另存位置，选取期间暂停远端输入。请选一个新文件名，不能覆盖已有文件。远端取消任务后，本机已经打开的选择窗口仍需手动关闭。Android 使用系统文件选择器。大数据分块走独立有序 WebRTC 通道，不经过信令服务器。

## 本机验证

```powershell
cd apps/remote-assistance-server
npm ci --ignore-scripts
npm test
npm start
```

客户端信令地址填 `ws://127.0.0.1:18790/signal`。健康检查地址为 `http://127.0.0.1:18790/healthz`。默认无 STUN/TURN，适合在同机或可直接互访的网络验证。会话邀请 5 分钟有效，双方加入后会话最长 60 分钟。主动退出、超时及被控端断开会结束本次会话。开发版 Android 安装包默认禁止明文连接，手机请使用 `wss://`。

### Android 网络切换与信令续接

先更新信令服务，再更新两端应用。更新服务前留出当前会话结束的时间。重启会清空内存里的房间。沿用原有信令地址、访问控制、账号配置和中转配置，无需新端口。

新版 Android 保持 WebRTC 持续收集网络候选。默认网络切换或信令连接异常中断时，已配对的手机尝试用同一个会话恢复信令。服务端在发现异常断开后最多保留 12 秒，客户端最多尝试约 11 秒。正常退出立即结束。该恢复窗口独立于 WebRTC 的路径协商超时，不承诺画面始终连续。

反向代理须保留 `Origin` 和 `Sec-WebSocket-Protocol`，并将同一会话的重连路由至原进程。支持续接的 Android 会额外声明 `lolicode-viewer-resume-v1`。配对时仅向该手机下发恢复凭证，成功后轮换，不延长会话或授予新的控制权限。每个方向最多保留最近 128 条且最多 64 KiB 的已加密信令，按已收到的条数补发。恢复超时或缺失部分已不在缓存中时，需要重新建立会话。旧服务仍可连接，但不提供信令续接。

## 跨网部署

让 Node.js 24 服务监听回环地址，由 HTTPS 反向代理将 `/signal` 转发到本机 `http://127.0.0.1:18790/signal`，启用 HTTP/1.1 WebSocket Upgrade 并保留 `Origin`。客户端使用 `wss://` 地址。代理读取超时至少设为 30 秒，服务每 15 秒发送一次心跳。信令房间只存在于单进程内存，代理应将两端转发至同一实例。

| 环境变量 | 用途 |
| --- | --- |
| `REMOTE_ASSISTANCE_HOST` | 默认 `127.0.0.1`。 |
| `REMOTE_ASSISTANCE_PORT` | 默认 `18790`。 |
| `REMOTE_ASSISTANCE_ALLOWED_ORIGINS` | 可选，逗号分隔并替换默认列表。默认接受 Tauri 本地来源及 `localhost`、`127.0.0.1` 的 Vite `3000` 和 `3001` 端口。额外网页来源填写完整 HTTPS 或回环 HTTP Origin。Android 使用固定来源 `https://remote-assistance.android.lolicode.com`，仅可作为协助端加入。 |
| `REMOTE_ASSISTANCE_ACCESS_TOKEN` | 手工邀请模式的共享端访问令牌。使用手工邀请且对外运行时配置。 |
| `REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET` | 账号设备列表模式的票据签名密钥。与 companion 服务的 `COMPANION_REMOTE_ASSISTANCE_SECRET` 相同。 |
| `REMOTE_ASSISTANCE_STUN_URLS` | 可选，逗号分隔，例如 `stun:turn.example.com:3478`。 |
| `REMOTE_ASSISTANCE_TURN_URLS` | 可选，逗号分隔，例如 `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`。 |
| `REMOTE_ASSISTANCE_TURN_SECRET` | 开启 TURN 时必填。填写 coturn 的 `static-auth-secret`，与共享端访问令牌分别生成。 |
| `REMOTE_ASSISTANCE_TURN_PRIMARY_URLS` / `REMOTE_ASSISTANCE_TURN_PRIMARY_SECRET` | 主中转节点的地址和 REST 密钥。与备用节点成对配置。 |
| `REMOTE_ASSISTANCE_TURN_FALLBACK_URLS` / `REMOTE_ASSISTANCE_TURN_FALLBACK_SECRET` | 备用中转节点的地址和独立 REST 密钥。 |

生成各自的随机密钥可运行 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`。共享端访问令牌只给有权发起手工邀请的人。开启 TURN 时，至少配置共享端访问令牌或账号票据签名密钥。TURN 密钥只配置在服务端，连接双方收到约一小时内有效的临时分配凭证。

## 启用账号设备服务

在现有 [companion 服务](../../packages/companion-relay/README.md) 中配置
`COMPANION_REMOTE_ASSISTANCE_SECRET` 和 `COMPANION_REMOTE_ASSISTANCE_SIGNAL_URL`。
两项分别对应信令服务的 `REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET` 和公开的
`wss://` 地址。桌面和 Android 登录同一 LoliCode 账号后，可从设备列表向在线桌面发起请求。
被控端同意后，双方使用各自的临时房间票据加入信令。只配置账号票据密钥时，信令端要求两端均提供票据。

跨网部署时同时配置 STUN 和 TURN。客户端先用本地候选和 STUN 尝试直连，直连失败或 5 秒内未连接时再尝试已配置的 TURN。使用单级中转时该轮最长等待 20 秒。使用主备两级中转时，主节点和备用节点的协商超时分别为 10 秒和 20 秒。运行中短暂断开时先等待 8 秒恢复，连接明确失败时可提前进入下一轮。没有下一条可用路径时会结束连接。

两端均支持分级中转时，信令为两端分别发放两个节点的临时凭据。直连失败后先尝试主节点，主节点超时再尝试备用节点。旧客户端继续使用 `REMOTE_ASSISTANCE_TURN_URLS` 配置。两个节点的 REST 密钥各自使用独立的值，与支持旧版的中转密钥分开。

### 画质与网络诊断

- 选择「自动」时，WebRTC 负责实时带宽估计和发包。接收端约每 2 秒回报一次统计数据。连续两次丢包率至少 3%，或往返延迟相对近期基线升高至少 90 毫秒且抖动至少 25 毫秒时，被控端会临时限制编码码率和帧率。连续四次反馈平稳后逐步放宽。超过 6 秒没有有效反馈时，在下一轮检查中解除临时限制。手动码率优先。
- Windows 的 DXGI 采集在桌面静止时约每 250 毫秒输出一次，画面或视频内光标变化可提前更新。网络降档后，DXGI 与 GDI 两条路径都会同步降低采集帧率。判断是否卡顿时，请在被控端连续滚动页面，结合接收帧率、丢包率和延迟观察。静止时的低帧率本身不会触发网络降档。
- 建连时优先选择系统报告可流畅、高效编码的 WebRTC 格式。探测不支持或超时时仍可按常规顺序协商。被控端面板可查看实际编码格式及可用的每帧编码耗时。「高效编码」只在浏览器报告高能效时显示，单凭 H.264 格式不能确认硬件加速。
- 同一连接恢复后，若仍缺少画质信息，更新后的接收端可通过现有数据通道发送 `stream-sync-v1`，请求重发画质、采集选项及屏幕列表。这条消息不授予键鼠或剪贴板权限，无需修改信令服务。

可从 [coturn 配置样例](deploy/coturn.conf.example) 开始。补全私有配置中的共享密钥、公网映射、证书和端口。样例使用 IPv4，示例端口为 `3478/udp`、`5349/tcp` 和 `49160–49200/udp`，按实际监听开放。为 TURN 配置公网中转出口，阻断通往内网、云主机元数据地址和本机管理服务的路由。若部署环境使用公有地址段标记内网网段，也需阻断通往这些网段的流量。按实际容量设置带宽和分配额度。可参考 [coturn 配置说明](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)。
