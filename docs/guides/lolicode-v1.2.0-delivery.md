# LoliCode 1.2.0 交付记录

2026-12-18 发布 Windows x64 NSIS 签名安装版、便携 ZIP、Tauri 应用内签名更新，以及配套 Android 客户端 `0.1.0-alpha.5`（`versionCode = 5`）。产品版本与原生更新版本均为 `1.2.0`，Windows 与 Android 产物来自同一冻结源码快照。[GitHub 发行说明](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.0)

## 产物字节

| 文件 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `LoliCode-1.2.0-Windows-x64-Setup.exe` | 167,931,966 | `4d7bff9a429e295488fa8450e034d3a6cb9c5583d6fc72afc343ad802aca334b` |
| `LoliCode-1.2.0-Windows-x64-Setup.exe.sig` | 420 | `911bff1230595c4a5ea029c3f2f5403cb61b997ec050c0c4e6667715f8d02255` |
| `LoliCode-Portable.zip` | 252,192,249 | `7090185a4326eaa8e7ed0ba822bbdbe7c9f37fe5c9bdc0eb40027511f27ee6ea` |
| `LoliCode-Android-0.1.0-alpha.5.apk` | 54,045,430 | `473d59eabcc7d730d7b47f1988d275643be594eae9ee521446861194192b50e9` |
| `release-build.json` | 1,576 | `2ab9d5da4d1417e8f3b497e6a57e08b84e6d51f75385e8ee3a105119eba246fa` |

- DeepSeek Harness 内置运行时升级至 `0.3.0-rc.3`（Node `24.22.3`）；分发裁剪新增移除未在桌面端暴露的 `@deepseek-ai/dsh-experimental-inspector/lib/devtools`（771 个文件、约 22.9 MiB，解决 Windows NSIS 超长路径问题）。
- Android 签名沿用既有证书（v2/v3 签名通过，16 KiB 对齐），证书 SHA-256 为 `eb0e915a10376a0c88f1b31f4a4a76ce3029c30984ff7ff1ecab5d08bf823946`。

## 验收

- **测试与静态检查**：前端 `pnpm typecheck`、`pnpm test:unit`（332 文件 / 4,230 项通过）、`pnpm build:renderer`、发版/NSIS/看板娘/Android 下载脚本 43 项测试、Rust 单元回归（211 项）及 Android 冻结源码 `:app:testDebugUnitTest` + `:app:lintVitalRelease` + R8 构建全部通过。
- **Windows 载荷与离线自检**：冻结模式 `lolicode-nsis-built-payload.test.mjs` 5/5 通过（30,603 个实际安装文件、664 份技能许可证、2 份 WebRTC 许可证双重哈希核验，提取主程序离线自检通过）；`lolicode-portable.mjs` 组装并逐文件校验 30,606 个便携包文件及离线运行时自检通过。
- **GitHub 与公网交付**：[GitHub Release `lolicode-v1.2.0`](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.0)（ID `487368214`，已发布并设为 Latest）5 个附件 digest 全部匹配。`lolicode-verify-delivery.mjs` 通过双正式更新源一致性、GitHub Latest 及 3 份 Windows 产物经 `lolicode.com` 302 跳转后的匿名完整下载校验；`release-build.json` 与 Android APK 亦通过匿名完整下载哈希核验。
- **官方 Tauri Updater SDK**：基于 `MockRuntime` 对候选源 `1.2.0-candidate.json` 与默认正式源 `stable.json` 分别以 `1.1.6` 实测检出 `1.2.0`、完整下载 167,931,966 字节并验签通过（`signature_verified`）；以 `1.2.0` 自检返回 `up_to_date`（下载 0 字节）。旧版迁移源 `latest.json`（4.2.0 / 1.1.0）SHA-256 `9890819f3691137c79f8d8feccfed6359f37d051cdd3d8d44975b4f5caf0c4f3` 保持不变。
- **官网与移动端入口**：[官网](https://lolicode.com/)、[正式更新源](https://tools.treasuregrove.art/lolicode/updates/stable.json) 与 [官网下载清单](https://lolicode.com/downloads/updates/latest.json) 字节完全一致（SHA-256 `b6d02c7a4e978c1ce0d02f586d2121a620bbff9736236565d67f5e2c90b548e7`）；[移动端下载页](https://lolicode.com/mobile/) 及 [版本化 APK 入口](https://lolicode.com/downloads/android/0.1.0-alpha.5/LoliCode-Android-0.1.0-alpha.5.apk) 已上线（302 跳转至同版 GitHub 附件），原有 `0.1.0-alpha.4` 静态文件与路由均保留。
- **R2 镜像**：本轮未同步 R2，默认下载源保持 GitHub。

## 适用范围与未执行项

- 官方 Updater SDK 验收使用 `MockRuntime`，不执行真实安装器写入、WebView 启动或真实用户配置覆盖升级；本轮未在隔离 Windows 账户中运行上一版 `1.1.6` 到 `1.2.0` 的实机原地覆盖安装脚本。
- Android 仍属 alpha 通道，系统锁屏推送暂未启用；本轮在小米平板 6 Pro 上完成了 Debug 包冷启动烟测，因设备处于锁屏状态未执行签名 Release APK 的真机交互走查。

## 构建摘要

- 发布源码提交：`20be6e64391fcf59ae1d4e2eab47d24e815eac7a`（[源码](https://github.com/treasureGrove/LoliCode/tree/20be6e64391fcf59ae1d4e2eab47d24e815eac7a)）
- 冻结快照提交：`1e500dbe0e142678ab97cf09d6f586c6587b2ce3`，冻结树：`825cec0492afe0710a6278355c612e9e85c56800`，源归档 SHA-256：`61e95951aae38f7a45c2da14811895fd7e96c5f47d7d5393893788f8306215f8`
- 正式更新源 SHA-256：`b6d02c7a4e978c1ce0d02f586d2121a620bbff9736236565d67f5e2c90b548e7`
- 公开构建记录：[release-build.json](https://github.com/treasureGrove/LoliCode-Releases/releases/download/lolicode-v1.2.0/release-build.json)
