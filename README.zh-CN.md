# Quokka

[English](README.md) | 简体中文

[![Check](https://github.com/ginkolic/quokka/actions/workflows/check.yml/badge.svg)](https://github.com/ginkolic/quokka/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

> 持续开发中：守护进程（daemon）与 Web、桌面端（Electron）、移动端（Expo / Android）均可运行，支持设备配对与远程访问。目前尚未发布正式稳定版，滚动预发布安装包见 [GitHub Releases](https://github.com/ginkolic/quokka/releases)。

一个运行在你自己电脑或服务器上的个人助手。你只需要和一位助手对话；它帮你盯着重要事项，把具体工作分派给合适的外部 Agent（目前已接入 `agy`、`pi`、`Codex`、`Claude Code`，复用你本地已配好的 CLI），只在需要你拍板或审批时才来找你。

![Quokka 今天页预览](apps/web/test/screens/baseline/today-desktop-light.png)

## 推荐先读

- [愿景 (Vision)](docs/VISION.md)：为什么做 Quokka，以及它明确不做什么。
- [产品设计 (Product)](docs/PRODUCT.md)：核心概念、首版场景、执行器与审批机制。
- [界面规范 (Design)](docs/DESIGN.md)：视觉、文案与交互规则。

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
docs/            愿景、产品与设计文档
```

## 快速开始与开发

需要 **Node.js 24.21+** 和 **pnpm**（`corepack enable` 或 `pnpm@12.23.0`）。Node 直接运行 daemon 的 TypeScript 源码。

```sh
pnpm install

# 启动桌面端（构建 Web 与 Electron 壳并自动拉起本地 daemon）
pnpm --filter @quokka/desktop dev

# 或分别启动 daemon 与 Web 前端
pnpm --filter @quokka/daemon start
pnpm --filter @quokka/web dev

# 格式检查、类型检查、Web/桌面端构建及全量测试
pnpm check
pnpm format
```

可直接下载的桌面端滚动安装包与 Android OTA 包位于 [GitHub Releases](https://github.com/ginkolic/quokka/releases)。

## 安全与参与贡献

- 安全边界与私密漏洞上报：[SECURITY.md](SECURITY.md)
- 开发流程与 PR 规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 社区行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## 开源协议

[Apache-2.0](LICENSE)
