# 从 GitHub 安装

这份插件可以用三种方式装到 DeepSeek Harness 里。

## 方式一：克隆后目录安装（最稳）

```bash
git clone https://github.com/Yannis931123/dsh-model-monitor.git
cd dsh-model-monitor
pnpm install --ignore-scripts
```

第二步**不能省**：插件把 `@deepseek-ai/schemastery` 声明成了普通依赖，`link:` 方式安装时 pnpm 不会替它装依赖，必须先在插件目录里跑一次。

然后在 DSH 里：**插件（Plugins）→ 添加插件（Add plugin）**，选择克隆下来的目录。

## 方式二：命令行 link

```bash
dsh plugin --profile <你的profile> add link:<克隆路径>
```

同样要保证 `<克隆路径>/node_modules/@deepseek-ai/schemastery` 存在（即先跑过 `pnpm install`）。

## 方式三：复制进 workspace

把整个目录复制到你的 DSH workspace，再按方式一或二安装。这种方式下依赖解析最省心，因为 Node 会顺着目录向上找。

## 装完检查

打开浏览器控制台，应能看到：

```
[model-monitor] ✓ sidebar.panellist
[model-monitor] ✓ main
```

左侧导航会出现「模型监控」。点开就能看到后台已经采好的结果。

如果面板是空的，等一两分钟——首轮采样要跑 2~3 分钟（只测有积分的渠道，约 110 个模型）。

## 依赖说明

```json
"dependencies": {
  "@deepseek-ai/schemastery": "^3.19.0"
}
```

只有一个依赖，且在 npm 上公开可安装。它提供 DSH 加载插件时要求的 `Config.validate`。

> 曾经尝试过完全不依赖它、手写一个带 `validate` 的对象，但宿主会调用更多 Schemastery 方法，手写版撑不住。所以老实声明依赖，并在本文档里写清 `pnpm install` 这一步。
