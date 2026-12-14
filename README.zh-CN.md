# Quokka

[English](README.md) | 简体中文

[![Check](https://github.com/ginkolic/quokka/actions/workflows/check.yml/badge.svg)](https://github.com/ginkolic/quokka/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

> 持续开发中：守护进程（daemon）与 Web、桌面端（Electron）、移动端（Expo / Android）均可运行，支持设备配对与远程访问。目前尚未发布正式稳定版，滚动预发布安装包见 [GitHub Releases](https://github.com/ginkolic/quokka/releases)。

一个运行在你自己电脑或服务器上的个人助手。你只需要和一位助手对话；它帮你盯着重要事项，把具体工作分派给合适的外部 Agent（目前已接入 `agy`、`pi`、`Codex`、`Claude Code`，复用你本地已配好的 CLI），只在需要你拍板或审批时才来找你。

![Quokka 的对话页，里面有一个进行中的任务和一张审批卡](apps/web/test/screens/baseline/chat-desktop-light.png)

## 现在能做什么

- **一个对话入口。** 直接用大白话说。简单问题当场回答，默认就能搜索网页；需要动手的事会变成任务。
- **任务交给你已有的 Agent。** 仓库任务在单独的 git worktree 里进行，不动你正在用的代码目录。一个任务可以分给几个 Agent，先后接力或同时进行（“让 claude 起草方案，再交给 codex 实现”）。
- **需要你。** 等你处理的审批、问题和 GitHub 事项都在一处，各设备同步。
- **审批。** Quokka 自己的操作可选“每次都问”“自动”或“完全放行”。以你的名义发送、付款、公开发布、无法撤回的删除和凭据变更，每次都会问你。各 Agent CLI 沿用自己的审批模式，它们的请求会以审批卡出现。
- **例行。** 每日简报、定时检查和提醒。
- **插件、技能与记忆。** Web、GitHub、飞书、MCP 服务（远程或本地）、`SKILL.md` 技能，以及保存在本机的长期记忆。

## 推荐先读

- [愿景 (Vision)](docs/VISION.md)：为什么做 Quokka，以及它明确不做什么。
- [产品设计 (Product)](docs/PRODUCT.md)：核心概念、首版场景、执行器与审批机制。
- [界面规范 (Design)](docs/DESIGN.md)：视觉、文案与交互规则。
- [内部机制 (Architecture)](docs/ARCHITECTURE.md)：任务交接、工作区、执行器和插件网关如何运作。

## 目录结构

```
apps/
  daemon/        常驻守护进程（Node + TypeScript）
  web/           Web 应用（React + Vite + Tailwind + Base UI）
  desktop/       桌面客户端（Electron，内置 daemon）
  mobile/        手机客户端（Expo；优先支持 Android，iOS 暂未构建）
packages/
  protocol/      所有端共用的 API 与事件协议定义
  tokens/        设计 Token（自动生成 CSS 与 Expo 主题）
  client-core/   Web 与移动端共享的连接与状态逻辑
  strings/       用户可见文案目录
  plugin-sdk/    插件开发接口定义
plugins/         内置插件：Web、GitHub、Feishu（飞书）
docs/            愿景、产品、设计与内部机制文档
```

## 快速开始与开发

需要 **Node.js 24.21+** 和 **pnpm**（`corepack enable` 或 `pnpm@12.23.0`）。Node 直接运行 daemon 的 TypeScript 源码。

```sh
pnpm install

# 启动桌面端（构建 Web 与 Electron 壳并自动拉起本地 daemon）
pnpm --filter @quokka/desktop dev

# 或分别启动 daemon 与 Web 前端。daemon 会打印登录链接，
# 打开时把链接里的地址换成 http://localhost:5173
pnpm --filter @quokka/daemon start
pnpm --filter @quokka/web dev

# 格式检查、类型检查、Web/桌面端构建及全量测试
pnpm check
pnpm format
```

要让 Quokka 执行任务，至少要装好并登录一个 Agent CLI：`agy`、`pi`、`codex` 或 `claude`。助手本身还需要一个模型，首次启动时设置：API 密钥、本地模型或网关，或者订阅。

### 现成的安装包

- **桌面端：** 滚动安装包在 [GitHub Releases](https://github.com/ginkolic/quokka/releases/tag/desktop-latest)。macOS 版随 `main` 重新构建；Windows 版是手动构建的，可能较旧。Linux 请用 `pnpm --filter @quokka/desktop pack:linux` 自己打包。
- **Android：** 用 **Mobile Android APK** 工作流构建 APK，见 [apps/mobile](apps/mobile/README.md)。`mobile-ota-latest` 里只有给已安装应用用的更新包，不能直接安装。

## 安全与参与贡献

- 安全边界与私密漏洞上报：[SECURITY.md](SECURITY.md)
- 开发流程与 PR 规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 社区行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## 开源协议

[Apache-2.0](LICENSE)
