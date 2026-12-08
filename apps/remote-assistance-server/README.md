# 远程协助信令

信令服务转发每次协助会话的加密 WebRTC 握手。两个客户端先通过 ICE 寻找直连路径，配置 coturn 后可以在直连失败时使用 TURN 中转。TURN 与信令各自运行。屏幕数据走 WebRTC。

## 发起一次协助

被控电脑和 Android 平板分别打开 LoliCode 应用。

- **账号设备**。两端登录同一个 LoliCode 账号后自动登记。平板在工作台或「设备 → 远程桌面」查看在线电脑并点击「连接」。电脑收到提醒后，在「LoliCode 秘书」下方的「远程桌面」页面确认请求。
- **邀请码**。被控端切换到「邀请码」，填入信令服务器地址，选择「共享本机桌面」并生成邀请。如果信令服务要求共享端令牌，在此处填入。协助方可以在电脑上选择「协助另一台电脑」，或在 Android Debug 包打开「设备 → 远程桌面 → 邀请码测试」，输入相同地址和邀请码。

被控端在系统选择器中选择要分享的画面。连接后，两端可查看实际路径是点对点直连还是 TURN 中转。

要允许对方操作，在 Windows 单显示器上共享完整屏幕，点击「允许键鼠控制」并确认本机弹窗。平板可以直接触控或把屏幕用作触控板，发送点按、滚动和基础按键。两端更新后，平板还可发送左键拖拽和输入法文字。授权最多 20 分钟。按本机 `Ctrl+Shift+F11` 可撤销键鼠授权，点击「结束会话」可停止画面和键鼠。

退出远程桌面页会结束当前会话。账号保持登录且电脑应用仍在运行时，设备会继续出现在同账号设备列表。退出账号后停止接收请求。重新连接时发起新请求或生成新邀请码。

## 本机验证

```powershell
cd apps/remote-assistance-server
npm ci --ignore-scripts
npm test
npm start
```

客户端信令地址填 `ws://127.0.0.1:18790/signal`。健康检查地址为 `http://127.0.0.1:18790/healthz`。默认无 STUN/TURN，适合在同机或可直接互访的网络验证。会话邀请 5 分钟有效，双方加入后会话最长 60 分钟。任一端断开即结束本次会话，重新连接时从共享端生成新邀请。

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

生成各自的随机密钥可运行 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`。共享端访问令牌只给有权发起手工邀请的人。开启 TURN 时，至少配置共享端访问令牌或账号票据签名密钥。TURN 密钥只配置在服务端，连接双方收到约一小时内有效的临时分配凭证。

## 启用账号设备服务

在现有 [companion 服务](../../packages/companion-relay/README.md) 中配置
`COMPANION_REMOTE_ASSISTANCE_SECRET` 和 `COMPANION_REMOTE_ASSISTANCE_SIGNAL_URL`。
两项分别对应信令服务的 `REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET` 和公开的
`wss://` 地址。桌面和 Android 登录同一 LoliCode 账号后，可从设备列表向在线桌面发起请求。
被控端同意后，双方使用各自的临时房间票据加入信令。只配置账号票据密钥时，信令端要求两端均提供票据。

跨网部署时同时配置 STUN 和 TURN。客户端先用本地候选和 STUN 尝试直连，失败或 12 秒内未连接时再尝试 TURN。

可从 [coturn 配置样例](deploy/coturn.conf.example) 开始。补全私有配置中的共享密钥、公网映射、证书和端口。样例使用 IPv4，示例端口为 `3478/udp`、`5349/tcp` 和 `49160–49200/udp`，按实际监听开放。为 TURN 配置公网中转出口，阻断通往内网、云主机元数据地址和本机管理服务的路由。若部署环境使用公有地址段标记内网网段，也需阻断通往这些网段的流量。按实际容量设置带宽和分配额度。可参考 [coturn 配置说明](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)。
