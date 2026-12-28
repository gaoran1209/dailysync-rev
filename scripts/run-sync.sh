#!/bin/bash
#
# launchd 调用的包装脚本。直接跑也可以：scripts/run-sync.sh [1|2]
#
# 它负责 launchd 环境里没有、但无人值守必须有的东西：
#   - 绝对路径的 node（launchd 的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin）
#   - 互斥锁（上一轮没跑完时不要叠上去）
#   - 硬超时（这台机器上没有 flock/timeout 命令，都是手写的）
#   - 日志落盘 + 按天轮转
#
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DAILYSYNC_DATA_DIR:-$HOME/.dailysync}"
LOG_DIR="$DATA_DIR/logs"
LOCK_DIR="$DATA_DIR/sync.lock"
LOCK_PID_GRACE_SECONDS="${DAILYSYNC_LOCK_PID_GRACE_SECONDS:-5}"
TIMEOUT_SECONDS="${DAILYSYNC_TIMEOUT_SECONDS:-900}"
LOG_KEEP_DAYS="${DAILYSYNC_LOG_KEEP_DAYS:-14}"

# node 的位置：优先 Homebrew（路径稳定），否则回退到 PATH 里能找到的
resolve_node_bin() {
    local bin="${DAILYSYNC_NODE_BIN:-/opt/homebrew/bin/node}"
    if [ ! -x "$bin" ]; then
        bin="$(command -v node || true)"
    fi
    if [ -z "$bin" ] || [ ! -x "$bin" ]; then
        echo "找不到 node，请设置 DAILYSYNC_NODE_BIN" >&2
        return 127
    fi
    echo "$bin"
}

LOG_FILE="$LOG_DIR/sync-$(date +%Y-%m-%d).log"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG_FILE"; }

read_lock_pid() {
    if [ -f "$LOCK_DIR/pid" ]; then
        tr -d '[:space:]' < "$LOCK_DIR/pid" 2>/dev/null || true
    fi
}

lock_age_seconds() {
    local mtime="" candidate="" now
    if candidate="$(stat -f %m "$LOCK_DIR" 2>/dev/null)" && [[ "$candidate" =~ ^[0-9]+$ ]]; then
        mtime="$candidate"
    elif candidate="$(stat -c %Y "$LOCK_DIR" 2>/dev/null)" && [[ "$candidate" =~ ^[0-9]+$ ]]; then
        mtime="$candidate"
    fi
    now="$(date +%s)"
    if [[ "$mtime" =~ ^[0-9]+$ ]]; then
        echo $(( now - mtime ))
    else
        echo 0
    fi
}

cleanup_lock() {
    local owner
    owner="$(read_lock_pid)"
    if [ "$owner" = "$$" ] && [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ]; then
        rm -rf "$LOCK_DIR"
    fi
}

main() {
    local NODE_BIN
    NODE_BIN="$(resolve_node_bin)" || exit $?

    mkdir -p "$LOG_DIR"

    # ---- 互斥：mkdir + pid 目录锁（与自动部署工具 lock_dir 共用同一协议） ----
    if [ -L "$LOCK_DIR" ] || { [ -e "$LOCK_DIR" ] && [ ! -d "$LOCK_DIR" ]; }; then
        log "锁路径非法（非目录或符号链接）：${LOCK_DIR}，本次跳过"
        exit 1
    fi

    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        STALE_PID="$(read_lock_pid)"
        if [[ "$STALE_PID" =~ ^[0-9]+$ ]] && [ "$STALE_PID" -gt 0 ]; then
            if kill -0 "$STALE_PID" 2>/dev/null; then
                log "锁目录已被占用（pid ${STALE_PID}），本次跳过"
                exit 0
            fi
        elif [ -d "$LOCK_DIR" ]; then
            LOCK_AGE="$(lock_age_seconds)"
            if [ "$LOCK_AGE" -lt "$LOCK_PID_GRACE_SECONDS" ]; then
                log "锁目录刚创建（${LOCK_AGE}s），等待写入 pid，本次跳过"
                exit 0
            fi
        fi
        log "发现残留的锁（pid=${STALE_PID:-未知}，进程已不在或已过期），清理后继续"
        rm -rf "$LOCK_DIR"
        if ! mkdir "$LOCK_DIR" 2>/dev/null; then
            log "抢锁失败，本次跳过"
            exit 0
        fi
    fi
    echo $$ > "$LOCK_DIR/pid"
    trap cleanup_lock EXIT

    # ---- 代理会把出站流量绕到别的出口；同步一律走系统默认路由 ----
    unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

    log "===== 开始同步 ${*:-全部账号} (node $("$NODE_BIN" -v)) ====="

    "$NODE_BIN" "$REPO_DIR/dist/sync.js" "$@" >> "$LOG_FILE" 2>&1 &
    CHILD_PID=$!

    # ---- 手写超时：每秒看一次，超时先 TERM 再 KILL ----
    ELAPSED=0
    while kill -0 "$CHILD_PID" 2>/dev/null; do
        if [ "$ELAPSED" -ge "$TIMEOUT_SECONDS" ]; then
            log "同步超过 ${TIMEOUT_SECONDS}s 仍未结束，强制终止"
            kill -TERM "$CHILD_PID" 2>/dev/null
            sleep 5
            kill -KILL "$CHILD_PID" 2>/dev/null
            wait "$CHILD_PID" 2>/dev/null
            log "===== 本次同步被超时终止 ====="
            exit 124
        fi
        sleep 1
        ELAPSED=$((ELAPSED + 1))
    done

    wait "$CHILD_PID"
    EXIT_CODE=$?
    log "===== 同步结束，退出码 $EXIT_CODE ====="

    # ---- 紧接着做一次健康检查，有问题就立刻推飞书 ----
    # 这是第一层告警：同步刚失败几秒内就能收到。第二层是 Hermes 定时任务「佳明同步健康巡检」
    # （每 30 分钟一次），负责兜住「这个脚本压根没被调起来」（Mac 睡了 / launchd 被卸载）这类情况。
    "$NODE_BIN" "$REPO_DIR/scripts/health-check.js" --notify >> "$LOG_FILE" 2>&1 || true

    # ---- 日志轮转 ----
    find "$LOG_DIR" -name 'sync-*.log' -type f -mtime "+$LOG_KEEP_DAYS" -delete 2>/dev/null

    exit $EXIT_CODE
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    main "$@"
fi
