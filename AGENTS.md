# AGENTS.md

本仓库为公开仓库。代码、文档、提交说明与 PR 描述中禁止写入设备地址、账号、邮箱、密钥、令牌、Cookie、私有仓库及其他项目的信息。

## 目录与凭据

- 开发目录：`~/02_Projects/dailysync`。所有改动在任务分支上完成，验证通过后经 PR 合并到 `main`。
- 生产目录：`~/04_Runtime/dailysync`。生产目录只接收部署，禁止在其中直接修改代码、切换分支或提交。
- 运行时数据目录：`~/.dailysync/`（可通过 `DAILYSYNC_DATA_DIR` 覆盖），独立于代码仓库之外，存放：
  - `garmin.db`：AES 加密的 OAuth session 与认证状态数据库。
  - `playwright/`：账号2 重新登录使用的 Chromium 持久化配置与站点 Cookie。
  - `fit/`：同步过程中下载的原始活动文件。
  - `logs/`：按天轮转的同步日志（`sync-YYYY-MM-DD.log`）。
  - `sync.lock/`：同步与部署共用的互斥锁目录。
  - `global_token.json`：国际区铸票的中间产物。
- 环境变量凭据位于运行目录的 `.env`（已被 `.gitignore` 忽略）。禁止读取、打印、写入文件或对话，禁止提交到仓库。
- 禁止将仓库目录与 `~/.dailysync/` 放入 iCloud 云盘；禁止删除或修改生产目录的 `.env` 与 `~/.dailysync/` 内的数据文件。
- 禁止读写 `/tmp`；测试或构建需要的临时文件放在仓库内已被 `.gitignore` 忽略的 `.work/` 目录。

## 同步过程不自动登录

- `yarn sync`（`src/sync.ts`）只消费 `~/.dailysync/garmin.db` 中已保存的 OAuth token，严禁在定时同步链路中加入自动账号密码登录或自动触发 MFA 的兜底逻辑。
- 国际区 `sso.garmin.com` 存在 Cloudflare 机器人检测，脚本密码登录会触发 429，重复尝试会升级为账号级封锁；账号2 国区开启了 ECG，密码登录会强制触发邮箱验证码。
- 认证确实失效时只抛出 `REAUTH_REQUIRED` 并触发告警，等待人工执行显式重新登录命令：
  - 账号1 国区：`corepack yarn relogin:cn 1`
  - 账号2 国区预检与重登：`corepack yarn relogin:check`、`corepack yarn relogin:account2`
  - 国际区浏览器铸票导入：`GARMIN_GLOBAL_TICKET='ST-…-cas' corepack yarn export:global-token` 后执行 `corepack yarn import:global-token <1|2>`
- 瞬时网络错误、超时与 HTTP 403 均保留已有登录态并跳过本轮同步；仅确凿的认证失效（HTTP 401、明确的 token 失效提示、`No OAuth2 token available` 等）才认定需要重新登录。
- 写入 SQLite 前必须校验 `oauth1.oauth_token` 与 `oauth1.oauth_token_secret`，进程退出前必须调用 `closeDB()` 完成 WAL checkpoint。

## 同步锁与避让时段

- 定时任务 `xyz.gaoran.dailysync` 每天北京时间 `10:20`、`14:20`、`22:00` 运行 `scripts/run-sync.sh`。
- 互斥锁使用目录锁 `~/.dailysync/sync.lock`（`$DAILYSYNC_DATA_DIR/sync.lock`），采用 `mkdir` 原子创建加写入 `pid` 文件的协议，与自动部署工具的 `lock_dir` 共用同一把锁：
  - 锁目录存在且 `pid` 对应进程存活时，视为正在占用；同步脚本直接跳过，自动部署工具等待下一轮。
  - 锁目录刚创建不足 5 秒且尚未写入有效 `pid` 时，视为正在抢锁并按占用处理。
  - 锁目录对应进程已退出，或缺少有效 `pid` 且存在时间达到 5 秒时，视为残留锁并清理后重试抢锁。
  - 退出清理仅在 `pid` 文件内容仍等于当前进程号时删除锁目录。
- 自动部署避开以下北京时间同步窗口（计划同步前 15 分钟至后 20 分钟）：`10:05–10:40`、`14:05–14:40`、`21:45–22:20`。

## 开发、测试与检查

- 安装依赖：`corepack yarn install --frozen-lockfile`（会完成原生依赖构建并登记当前仓库的 Playwright Chromium 引用）。
- 离线验证命令（均不依赖账号、`.env` 和外部网络）：
  - 类型检查：`corepack yarn typecheck`
  - 编译构建：`corepack yarn build`
  - 离线测试：`corepack yarn test`（先执行编译，再调用 Node 内置 `node --test` 运行 `test/` 下的离线测试）
- 开发与测试期间严禁触发真实同步、重新登录或飞书告警推送（禁止未经授权运行 `yarn sync`、`yarn relogin:*`、`yarn export:global-token`、`yarn import:global-token`、`node scripts/health-check.js --notify`）。

## 自动部署与恢复

- 合并到 `main` 后由自动部署工具在允许时段自动部署；创建 PR 时在说明中写明“合并即上线”。
- 自动部署在独立测试目录执行离线测试，测试通过且不在同步避让窗口、未占用 `sync.lock` 时，持锁更新生产目录的代码、依赖与 `dist/`。
- 常规部署严禁重新加载 `xyz.gaoran.dailysync`：因为 `scripts/install-launchd.sh` 生成的 plist 中 `RunAtLoad` 为 `true`，重新加载会立刻触发一次额外同步。
- 若变更涉及 `scripts/install-launchd.sh` 或定时任务配置，自动部署必须停止并通知人工确认后再处理。
- 部署后通过下一次定时同步日志与 `corepack yarn report` 核验双账号执行结果。
- 恢复到上一个版本的方法：在开发目录新建任务分支，使用文件编辑工具将受影响文件恢复为上一个正常版本，通过全量离线检查后经 PR 合并到 `main` 完成自动部署。禁止使用 Git 回滚命令或重写提交历史，禁止修改或删除 `~/.dailysync/` 与生产目录的 `.env`。若自动部署工具异常，先经人工确认后卸载对应的自动部署 LaunchAgent，定时同步继续运行当前稳定版本。
