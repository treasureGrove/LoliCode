# LoliCode 1.2.1 交付记录

2026-12-22 发布 Windows x64 NSIS 签名安装版、便携 ZIP 及 Tauri 应用内签名更新。产品版本与原生更新版本均为 `1.2.1`，Windows 产物来自同一冻结源码快照。[GitHub 发行说明](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.1)

## 产物字节

| 文件 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `LoliCode-1.2.1-Windows-x64-Setup.exe` | 167,972,137 | `766500fa70dff25c93924f746e09794942e3d8013017df6c3aa38d1d62193b23` |
| `LoliCode-1.2.1-Windows-x64-Setup.exe.sig` | 420 | `15357dd39a27e7464ccab76981b3ceaa6fca875eda7f857d1cb2fe04ec01606b` |
| `LoliCode-Portable.zip` | 252,303,427 | `25fcdf4b954f100b64faeb5dc8cfcc93bbb419cb2986d2d24b10a990ff142f20` |
| `release-build.json` | 1,227 | `4d873f1311773a129764438c4458f19099fe1197462bce76405ff0c0435b2412` |

- DeepSeek Harness 内置运行时保持 `0.3.0-rc.3`（Node `24.22.3`），并升级为常驻单进程守护引擎（`HarnessDaemon`）与动态路由网关（`HarnessGatewayHub`）。
- 同步修复旧会话目录迁移与冷读回退路径、远程桌面双 PC 互连以及明暗主题/侧边栏选中文本对比度。

## 验收

- **测试与静态检查**：`pnpm run typecheck` 通过；Harness 守护进程与桥接测试 `44/44` 通过（1 skipped）；发版与发布脚本测试 `19/19` 通过；Vitest 相关组件回归 `260/260` 通过（4 个测试文件）；Rust 回归（`harness_daemon` / `harness_desktop` / `harness_gateway` / `harness_prepare` / `harness_warm` / `harness_runtime` / `harness_sessions` / `remote_assistance`）`85/85` 通过（1 ignored）。
- **Windows 载荷与离线自检**：冻结模式 `lolicode-nsis-built-payload.test.mjs` `5/5` 通过（30,603 个实际安装文件、664 份技能许可证、2 份 WebRTC 许可证双重哈希核验，提取主程序离线自检通过）；`lolicode-portable.mjs` 组装并逐文件校验 30,606 个便携包文件及离线运行时自检通过（含读写、续聊与重启恢复）。
- **签名与清单验证**：`lolicode-release.mjs prepare` 与 `verify` 通过（公钥指纹 `6e5f32bd5f6dd5c1d6257dd65678288769aec4c729a86b7cf497b29668db0b51`，`signatureVerified: true`）。
- **GitHub 与公网交付**：[GitHub Release `lolicode-v1.2.1`](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.1)（已发布并设为 Latest）4 个附件 digest 全部匹配。`lolicode-verify-delivery.mjs` 通过双正式更新源一致性、GitHub Latest 及 3 份 Windows 产物经 `lolicode.com` 302 跳转后的匿名完整下载校验；`release-build.json` 亦通过匿名完整下载哈希核验。
- **官网与更新源**：[官网](https://lolicode.com/)、[正式更新源](https://tools.treasuregrove.art/lolicode/updates/stable.json) 与 [官网下载清单](https://lolicode.com/downloads/updates/latest.json) 字节完全一致（SHA-256 `2faf0293ddf4859c48229ef0fbdd9a18a277068d44228320be2bdd7f2727d2ac`）。旧版迁移源 `latest.json`（SHA-256 `9890819f3691137c79f8d8feccfed6359f37d051cdd3d8d44975b4f5caf0c4f3`）保持不变。
- **R2 镜像**：本轮未同步 R2，默认下载源保持 GitHub。

## 适用范围与未执行项

- 本轮未在隔离 Windows 账户中执行上一版 `1.2.0` 到 `1.2.1` 的实机覆盖安装与 MockRuntime 下载器演练。
- Android 客户端仍保持 `0.1.0-alpha.5`（未随本轮 Windows 补丁重发）。

## 构建摘要

- 发布源码提交：`b5ea8a41a5e5a283d801c5132d3db963772290df`（[源码](https://github.com/treasureGrove/LoliCode/tree/b5ea8a41a5e5a283d801c5132d3db963772290df)）
- 冻结快照提交：`84df84ed74263820861bf5c4e46649230ec4efa9`，冻结树：`f71c8e56922f29a8b1a2bf0964dac29b019640a9`，源归档 SHA-256：`d6d79e110702054141532b8b3c2502c8e067925eb93e9a72a1ee530b2db7fb5e`
- 正式更新源 SHA-256：`2faf0293ddf4859c48229ef0fbdd9a18a277068d44228320be2bdd7f2727d2ac`
- 公开构建记录：[release-build.json](https://github.com/treasureGrove/LoliCode-Releases/releases/download/lolicode-v1.2.1/release-build.json)
