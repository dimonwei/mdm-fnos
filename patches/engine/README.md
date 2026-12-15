# 引擎侧改动补丁（相对上游 Mister 下载管理器）

GPL-3.0 第 6 条要求随目标代码一并给出「完整的对应源码」。安装包里那个引擎
二进制并不是上游原样编出来的，而是打了下面这三个补丁之后编的，所以补丁本身
也算「对应源码」的一部分，必须跟着源码包一起发出去。

上游源码在源码包的 `upstream/misterdownloadmanager-main.tar.gz` 里，是**未改动的
原样压缩包**（补丁基于上游 **v0.6.0**，2026-12-14）。把这三个补丁按顺序打上去，
就能得到与安装包里完全一致的那份引擎源码
（已实测：打完补丁后与构建用的源码树逐个文件比对，`diff -rq crates/` 无任何差异）。

## 补丁清单

| 文件 | 改了什么 | 为什么改 |
|---|---|---|
| `0001-app-新增-peers-查询分支.patch` | `crates/app/src/app.rs`：查询分发里加一个 `peers` 分支，把当前连接逐条回给调用方 | 界面上的「详细情况」弹窗下半部分要显示每个连接的对端地址、客户端名、已下载/已上传、连接类型，上游没有这个查询 |
| `0002-ipc-新增-PeersAnswer-与-PeerRow.patch` | `crates/ipc/src/api.rs`：新增 `PeersAnswer`、`PeerRow` 两个结构与连接状态常量 | 上面那个查询的返回格式，两处必须配套 |
| `0003-torrent-默认-tracker-列表换-jsDelivr.patch` | `crates/torrent/src/public_trackers.rs`：默认列表地址从 GitHub 原始地址换成 jsDelivr 镜像 | 国内访问 GitHub 原始地址经常失败，取不到公共 tracker 列表 |

改动面就这三处，都是新增或常量替换，没有删改上游逻辑。

## 怎么打

```bash
# 1. 解出上游源码
tar xzf upstream/misterdownloadmanager-main.tar.gz
cd misterdownloadmanager-main

# 2. 按编号顺序打补丁（-p1 是因为补丁里的路径带 a/ b/ 前缀）
patch -p1 < ../patches/engine/0001-app-新增-peers-查询分支.patch
patch -p1 < ../patches/engine/0002-ipc-新增-PeersAnswer-与-PeerRow.patch
patch -p1 < ../patches/engine/0003-torrent-默认-tracker-列表换-jsDelivr.patch

# 3. 按上游自己的 README 编出引擎
```

用 `git apply -p1` 打也可以。想先确认能不能打上，加 `--dry-run`：

```bash
patch -p1 --dry-run < ../patches/engine/0001-app-新增-peers-查询分支.patch
```

补丁若因上游版本变化而打不上，说明拿到的是别的上游版本——安装包里的版本号写在
`packaging/fpk/manifest` 里，按那个版本取上游源码即可。

## 这个目录也会进源码包

`scripts/build-src.sh` 会把整个 `patches/engine/` 原样放进「对应源码」包的
`patches/engine/` 下。所以从 Releases 下的那个 `mdm-<版本>-source.tar.gz` 里，
这几个补丁本来就在，不需要另外找。
