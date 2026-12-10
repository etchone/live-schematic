# 桌面验收：真实 VS Code + 真实后端

这里放 Live Schematic 扩展的桌面端验收脚本。它们做的单元测试做不到的事：把
`frontend/` 原样打包成 VSIX、装进一个隔离的 VS Code、在私有 Xvfb 上打开真实
webview，对着真实后端断言页面里的图形、连线、拖拽持久化、刷新恢复、错误提示
和打包字节一致性。

脚本和 README 进 git；**下载得到的 1.7 GB 资产不进 git**，由 `setup.cjs` 一键
重建。原则是：能一键复测，能下载的东西不入库。

## 快速开始

```bash
cd frontend   # 脚本按自身位置解析仓库路径，从别处调用也可以，但推荐在这里

# 第一次跑会准备全部资产（约 1.7 GB，需要网络）。
node test/desktop/setup.cjs

# 然后三选一（或都跑）：
node test/desktop/verify-desktop.cjs --label desktop-$(date +%Y%m%d-%H%M)
node test/desktop/verify-desktop.cjs --hosted --label hosted-$(date +%Y%m%d-%H%M)
node test/desktop/verify-routes-local.cjs --label routes-$(date +%Y%m%d-%H%M)
```

默认被测后端是仓库根下的
`backend/build/http-limit-verify-20261209/live-schematic-backend`；`--backend`
和 `--assets` 一样按调用时的当前目录解析。

`setup.cjs` 幂等：每个资产单独判断，完整的打印 `ready` 并跳过；缺一个 deb
就只补那一个，其余不动；`--force` 才是三个资产全部重建。旧布局
（`backend/build/vscode-tooling/`、`backend/build/vscode-xvfb/`）里已有的资产
会被直接 rename 过来，不重复下载。

## 两种扩展使用方式，对应两种模式

| 命令 | 扩展怎么拿到后端 | 断言重点 |
| --- | --- | --- |
| `verify-desktop.cjs` | 脚本自己启动后端，写入 `liveSchematic.backendUrl` | 页面图形/连线/拖拽/刷新/错误面板/打包一致性 |
| `verify-desktop.cjs --hosted` | 扩展用 `backendExecutable` + `filelist` + `database` 自己拉起后端（端口由扩展用 `--port 0` 决定） | 上面全部，外加：扩展确实创建了配置的 db、拖拽存进了扩展拉起的那个后端、扩展关闭后该进程被回收 |
| `verify-routes-local.cjs` | 同默认模式，但额外断言“任意两条线不共线” | 首次渲染、拖拽保存后、刷新后三次检查 |

`--hosted` 模式下脚本无法预知扩展拿到的端口，所以它另起一个后端（`ref.f` /
`ref.db`）只用于取期望值；被测后端用 `project.f` / `hosted.db`，两个 db 分开，
避免 SQLite 写锁互相干扰。

## 资产表（全部由 `setup.cjs` 重建，全部被 .gitignore 忽略）

| 路径 | 大小 | 来源 / 重建方式 |
| --- | --- | --- |
| `assets/VSCode-linux-x64/` | 1.1 GB | 官方 tarball，版本 **1.149.0**：`https://update.code.visualstudio.com/1.149.0/linux-x64/stable`，解压后删除 tarball |
| `node_modules/` | 102 MB | `npm install`，只有两个依赖：`@vscode/vsce`（打包 VSIX）、`playwright-core`（驱动现成的 VS Code Electron，**不下载浏览器**） |
| `assets/vscode-xvfb/` | 6.6 MB | 6 个 apt deb（xvfb、xserver-common、x11-xkb-utils、libfontenc1、libxfont2、libunwind8）解包到同一个前缀，生成 `Xvfb-local` 和 `xkb` 链接 |
| `assets/npm-cache/` | 视情况 | `npm install` 使用的缓存，删除后重装会重新下载 |
| `assets/screens/` | 每跑约 0.6 MB | 脚本运行时生成 |
| `assets/live-schematic-<label>.vsix` | 每跑约 44 KB | 脚本运行时打包，运行结束可删 |

`node_modules/` 故意装在这里自己的 `package.json` 里，不加进
`frontend/package.json`：扩展本身保持“无运行时依赖、无构建步骤”。

Xvfb 那一步会改写一个路径：Ubuntu 的 Xvfb 二进制固定到
`/usr/bin/xkbcomp` 找键盘编译器，本目录不往系统里装任何东西，所以
`setup.cjs` 把这 8 个字节在原位改写成相对路径 `xkb`（其余偏移不变），再用
`assets/vscode-xvfb/xkb -> extracted/usr/bin` 让它在脚本的工作目录下解析到
解包出来的 `xkbcomp`。不改写的话 Xvfb 会在启动第一秒因为
`/usr/bin/xkbcomp: not found` 直接退出。这个改写由 setup 每次重建 Xvfb 时
自动完成，不需要手工处理。

`frontend/.vscodeignore` 已经排除 `test/**`，所以这个目录不会被 vsce 打进
VSIX；验收脚本会断言 VSIX 里没有 `test/` 文件。

## 常用选项

| 选项 | 作用 |
| --- | --- |
| `--backend <binary>` | 被测后端，默认 `backend/build/http-limit-verify-20261209/live-schematic-backend` |
| `--label <name>` | 本次标签，决定 `assets/screens/<label>/` 和 vsix 名字 |
| `--assets <dir>` | 资产根目录，默认 `frontend/test/desktop/assets`；缺失时的报错会提示先跑 setup |
| `--keep` | 失败/成功都保留临时目录，便于事后查看 |
| `--vsix <file>` | 跳过重新打包，直接用给定 VSIX |
| `--frontend <dir>` | 用另一份 `frontend/` 副本做失败注入，证明断言真的会失败 |
| `--module <name>` | 预览的模块名，默认 `demo` |
| `setup.cjs --force` | 三个资产全部重建 |
| `setup.cjs --proxy <url>` | 下载走代理（例如 `http://localhost:7890`，AGENTS.md 里的本地代理） |

## 产物

- `assets/screens/<label>/`：`00-*.png` … `05-*.png` 截图；失败时多一个
  `failure.json`，含页面错误、控制台错误、扩展宿主日志尾部、托管模式的数据库
  内容和进程信息。
- `assets/live-schematic-<label>.vsix`：本次打包的扩展，可直接
  `code --install-extension` 手动复现。
- 临时目录（打包副本、RTL 工程、VS Code 用户数据）在系统临时目录
  （`$TMPDIR`，通常是 `/tmp`）下，不写进仓库；成功时自动删除，失败时保留并在
  输出里列出路径。放这里的唯一原因：打包步骤要把 `frontend/` 复制到
  staging 目录，而 Node 拒绝把一个目录复制进它自己的子目录，`assets/` 正好在
  `frontend/` 里面。

跑完可以检查没有残留：

```bash
pgrep -af 'live-schematic-backend|Xvfb-local'
```

## 离线 / 网络慢

`setup.cjs` 的顺序是「能复用就复用」：

1. 如果旧位置 `backend/build/vscode-tooling/` 和 `backend/build/vscode-xvfb/`
   还有这些资产（迁移前的布局），setup 会**直接 rename 到新位置**，不重新下载。
2. 只有新位置缺失、旧位置也没有时才下载。下载走 `curl`（没有则 `wget`），
   失败会打印 URL 和 `--proxy` 提示。
3. 完全离线时：把 `vscode-linux-x64.tar.gz` 放到 `assets/` 下，把 6 个 .deb
   放到 `assets/vscode-xvfb/` 下（文件名见 `setup.cjs` 的 `DEBS` 表，sha256
   会校验），`node_modules/` 从任何一份旧安装 rename 过来，再跑 setup。
   `npm install` 的缓存固定在 `assets/npm-cache/`，所以也不会去碰 `~/.npm`。
4. 每一步缺失都会明确说是哪个文件、期望的版本/摘要，而不是最后才报一句
   “assets 缺失”。

`setup.cjs` 结束后会打印后端是否存在、Node 版本是否够 `--hosted` 用
（`node:sqlite` 需要 Node 22.5+），以及三条可复制的验收命令。

## 与 `npm test` 的关系

`cd frontend && npm test` 跑的是 `node --test test/`，只收集
`*.test.{js,mjs,cjs}` 等命名的文件；本目录的 `*.cjs` 不匹配，不会被当作测试
执行。桌面验收是独立入口，不进入单元测试的默认回归。

## 前置条件

- Linux x64。脚本用私有 Xvfb 显示，不需要桌面环境，也不需要 `xvfb` 装进系统。
- Node 22.5+（`--hosted` 用 `node:sqlite` 只读校验数据库）。
- `unzip`、`tar`、`curl` 或 `wget`；重建 Xvfb 资产需要 `dpkg-deb`。
- 一个可用的后端二进制（见 `--backend`）。
