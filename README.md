<p align="center">
  <img src="assets/icon.png" width="96" alt="MDM下载器">
</p>

<h1 align="center">MDM下载器 · 飞牛移植版</h1>

<p align="center">飞牛 NAS 上的原生下载应用。装完点开就能下，不用容器，不用记端口。</p>

<p align="center">
  <img src="assets/badge-version.svg" alt="版本 1.6.10">
  <img src="assets/badge-license.svg" alt="许可证 GPL-3.0">
  <img src="assets/badge-platform.svg" alt="平台 飞牛 x86">
  <img src="assets/badge-engine.svg" alt="引擎 Rust">
  <img src="assets/badge-ui.svg" alt="界面 React 与 TypeScript">
  <img src="assets/badge-size.svg" alt="安装包 31 MB">
</p>

<p align="center">
  <img src="assets/shot-1.png" width="86%" alt="桌面端任务列表">
</p>

<p align="center">
  <img src="assets/mobile-1.png" width="30%" alt="手机端界面（一）">
  <img src="assets/mobile-2.png" width="30%" alt="手机端界面（二）">
  <img src="assets/mobile-3.png" width="30%" alt="手机端界面（三）">
</p>

<p align="center"><sub>上面是 NAS 上打开的完整界面，下面是同一个地址在手机上打开的样子。</sub></p>

---

## 这是什么

飞牛应用中心里没有能打的下载工具。我把开源的 Mister（Rust 写的，HTTP、BT、磁力都支持）搬了过来，做成一个能直接装在飞牛上的应用包。

跟「拿容器跑个下载器」的区别是：它是**飞牛原生应用**。应用中心里有图标，点开就是完整界面，不用记端口、不用配反向代理，重启 NAS 也不会莫名起不来。数据全在你自己的盘上。

三块拼起来：改写过的引擎（Rust）、中间层（把页面和接口接到飞牛网关）、网页界面（React）。三块编进同一个 `.fpk`，装完就齐了。

## 能做什么

- **HTTP / FTP 下载**：多线程分片、断点续传。断了接着下，不用从头来
- **BT 与磁力**：种子和磁力都支持，能看每个对端的连接情况
- **队列与限速**：同时任务数、单任务限速、全局限速
- **自动分类**：按扩展名归到视频、音乐、压缩包、文档、程序
- **手机可用**：同一个地址，手机浏览器打开就是适配过的窄屏布局，不是按钮挤成一团的阉割版
- **远程访问**：局域网用 `http://<NAS地址>:8463` 打开，首次访问设个密码
- **AI 助手接入**：内置 MCP 服务，AI 客户端可以直接查任务、加任务
- **深色 / 浅色**：跟随系统，也能手动切

下载目录、缓存、HTTP 头、代理都在设置里改，不用碰配置文件。

## 安装

1. 到 [Releases](releases) 下载 `mdm-1.6.10-signed.fpk`
2. 飞牛「应用中心 → 手动安装」，选这个文件
3. 装完点开，就是上面那个界面

只支持 **x86 机型**（N100、J4125、i3 这一档）。ARM 装不上——包里编进去的二进制只针对 x86_64，不是配置问题。

系统要求 fnOS 1.2.x 及以上。安装包 31 MB，装完占约 90 MB。

## 从源码构建

需要 Node 20+、Rust 稳定版、`fnpack`，以及飞牛开发者中心签发的代码签名证书。

```bash
cd apps/web && npm ci && npm run build && cd ../..
bash scripts/package.sh
```

一条命令走完：同步进构建容器 → 编引擎和中间层 → 核对两个二进制的 glibc 下限 → 打包签名 → 同时出「对应源码」包。成品在 `packaging/out/`。

**引擎和中间层必须在 Debian bookworm 容器里编。** 飞牛是 Debian 12、glibc 2.36；在更新的发行版里编出来的二进制会要求 `GLIBC_2.38`，装上点启动直接闪退，界面上完全看不出是编译环境的问题。`package.sh` 会在出包前把这种情况拦下来。

第三方源码体积太大没有入库，构建前要自己准备，取法见 [`patches/engine/README.md`](patches/engine/README.md)。

## 项目结构

```
apps/bridge/      中间层（Rust）：页面转发、接口桥接、MCP 服务
apps/web/         网页界面（React + TypeScript + Vite）
packaging/fpk/    应用包骨架：清单、启停脚本、网关配置、图标
patches/engine/   引擎相对上游的补丁（属于「对应源码」的一部分）
scripts/          构建、同步、打包
```

引擎本体是上游 Mister 项目，本仓库只放补丁。三处改动写在那份 README 里：新增「逐条连接」查询、配套的返回结构、默认 tracker 换成国内可直连的镜像。

## 已知限制

- 只支持 x86_64，ARM 机型装不上
- 磁力解析靠 DHT。国内网络下 DHT 常常连不上，链接本身又没带 tracker 时会一直停在「解析中」——这点绕不过去。设置里的 tracker 列表能改善已有种子文件的任务，对正在解析的磁力无能为力
- 按 BEP 27，私有种子不会补公共 tracker，这是有意为之
- 引擎自身抛的原始报错还是英文；界面和中间层的提示都已中文
- 引擎、中间层、界面是三个进程，在飞牛上按一个应用整体启停，不能只装其中一块

## 许可

GPL-3.0，全文见 [LICENSE](LICENSE)。

引擎来自 [Mister 下载管理器](https://github.com/mister-framework/misterdownloadmanager)，同样是 GPL-3.0。我对它的改动全在 `patches/engine/` 下以补丁形式存放，可以逐条对照。分发安装包时必须一并提供「对应源码」，Releases 里的 `mdm-<版本>-source.tar.gz` 就是它，请一并保留。

感谢上游项目，以及飞牛社区提供的文档和工具。
