# dsh-version-status

[![npm](https://img.shields.io/npm/v/dsh-version-status?color=blue)](https://www.npmjs.com/package/dsh-version-status)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

DeepSeek Harness (DSH) 版本监控与一键升级助手插件：侧边栏恒定显示当前运行版本，双源探测最新发布并提供一键升级指令。

## 核心特性

- **侧栏常驻胶囊**：侧边栏底部恒定显示实际运行版本，自适应展开与折叠模式，新版本发布时琥珀呼吸灯与 UPGRADE 徽标提醒。
- **220ms 悬停预览卡**：鼠标在触发器上停留 220ms 弹出只读微卡，移出立即收起；主面板打开时不显示。内容取自已有状态、不额外发请求：当前通道与检查状态、运行版本、该通道最新版本、上次检查时间，以及 Latest / Next / Alpha 三通道版本一览（当前通道高亮）。折叠模式下面板改用视口坐标定位并自动夹在视口内，不会被侧栏裁切。
- **三通道与多源探测**：支持「稳定版 (Latest)」、「候选版 (Next)」与「尝鲜版 (Alpha)」三通道一键切换，并行探测 GitHub Releases 与 npm registry。
- **一键升级指令卡片**：点击展开版本对比详情，一键复制对应平台的 npm / pnpm / yarn 升级或容灾 Tarball 指令。
- **自动刷新与手动强刷**：首载后页面可见时每 5 分钟自动检查一次，页面重新可见或窗口重新获得焦点时立即刷新，隐藏页暂停轮询；普通自动刷新不带 `force`，手动「检查更新」以 `force=1` 绕开缓存刷新远程发布数据。若已有请求在途，自动刷新会合并复用在途请求，手动强刷则排队到其在途请求落定后立即执行。
- **轻量零构建与离线韧性**：纯原生 JS 零构建架构，15 分钟 TTL 缓存仅约束 npm / GitHub 远程发布数据，本机运行版本每次请求都重新探测并重新计算更新状态，网络超时与异常平滑降级。
- **多级本机版本探测**：优先解析 DSH CLI 入口的真实路径（兼容 Homebrew 等符号链接安装）并向上读取 `@deepseek-ai/dsh/package.json`；未命中时依次回退 npm 全局目录（含 macOS Homebrew 与 Linuxbrew 前缀）、`dsh --version` 与内置默认值，符号链接入口不再落入硬编码兜底版本。

## 安装与使用

### 一键安装

```bash
dsh plugin --profile web add dsh-version-status
```

> 或通过 GitHub 仓库安装：`dsh plugin --profile web add github:j2st1n/dsh-version-status`

### 快速使用

1. 安装完成后启动或重启 DSH Web 实例 (`dsh web`)。
2. 左边栏底部常驻版本胶囊，点击可展开版本对比与一键升级卡片。

### 卸载

```bash
dsh plugin --profile web remove dsh-version-status
```

## License

[MIT](./LICENSE)
