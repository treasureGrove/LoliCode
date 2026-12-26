# LoliCode 1.2.2 交付记录

2026-12-26 发布 [Windows x64 安装版和便携 ZIP](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.2)。本次从已发布的 1.2.1 独立制作补丁，修复模型列表忽略图片输入和工具能力声明的问题。更新后刷新模型列表。旧版更新说明中超长条目已缩短。

## 验收范围

- 桌面中转模块 13 项测试、前端版本与更新 20 项测试、发布与安装工具 36 项测试、TypeScript 与 renderer 构建通过。SDK 图片转发与审批测试通过。
- 服务端桥接另行上线。220 项测试通过，覆盖真实模型识图、自动选择工具和多轮结果回传。另用桌面 SDK 发出的 25 个工具定义验证读取、编辑和测试顺序。客户端工具执行结果由测试程序模拟。每次响应至多调用一个客户端函数，图片使用内嵌数据并计入请求大小上限。
- 安装载荷 5 项验收通过，核对 30,603 个实际文件、664 份技能许可和两份 WebRTC 许可。便携 ZIP 解压后逐个核对 30,606 个文件。两套载荷均通过离线运行时自检。
- 四个 GitHub 附件均通过 digest 和匿名完整下载哈希校验。官方更新 SDK MockRuntime 从候选源及正式源以 1.2.1 身份完成下载和验签，1.2.2 检查无更新。双正式源及 GitHub Latest 一致，旧迁移源保持原样。未执行真实 WebView 内安装或真实旧版覆盖升级。R2 未同步，默认源为 GitHub。

## 可复核摘要

- 源码提交 bc0abb1e01a4bc174b46eedb753d72d9d1c4a8ac，冻结提交 82f95282581a7c23a4401f03419fa3cfc9c7155c，树 aba692f8e1633670464bb2ccd5cc44fe580ba7fc。
- 源归档 SHA-256 为 1e9f8ae0a5b7ba90801d72eb299705fb03e78463bc205a074a0f3e44033960b9。
- 正式清单 SHA-256 为 2a65f00c9302922f47ac6175c8b5ca70547f796fea79e63374177a8589cae11c。
- 安装版 167,896,773 字节，SHA-256 为 6b5fa58cfa5e4d01f801b6e70e043f56ff293580ca12f10f67efea8f56811cbf。
- 便携版 252,291,873 字节，SHA-256 为 56bc14c02632fe02a57620ed52b6f6510b66f2476d7e5dc947ce1c4250ce27fd。
- 其他附件信息见[公开构建记录](https://github.com/treasureGrove/LoliCode-Releases/releases/download/lolicode-v1.2.2/release-build.json)。
