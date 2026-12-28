const { after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
    parseLarkCliError,
    decideNotify,
    larkCliEnv,
} = require('../scripts/health-check');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORK_ROOT = path.join(REPO_ROOT, '.work');

function createTempDataDir(prefix) {
    fs.mkdirSync(WORK_ROOT, { recursive: true });
    return fs.mkdtempSync(path.join(WORK_ROOT, prefix));
}

after(() => {
    if (fs.existsSync(WORK_ROOT) && fs.readdirSync(WORK_ROOT).length === 0) {
        fs.rmdirSync(WORK_ROOT);
    }
});

describe('health-check helpers', () => {
    it('parseLarkCliError 识别失败 JSON 并忽略成功响应', () => {
        assert.equal(parseLarkCliError(''), null);
        assert.equal(parseLarkCliError('plain text'), null);
        assert.equal(parseLarkCliError(JSON.stringify({ code: 0, msg: 'ok' })), null);
        assert.equal(parseLarkCliError(JSON.stringify({ ok: true })), null);

        const parsed = parseLarkCliError(JSON.stringify({
            ok: false,
            code: 99991663,
            error: {
                type: 'auth',
                subtype: 'token_expired',
                message: 'token invalid',
                hint: 're-login',
            },
        }));
        assert.match(parsed, /code=99991663/);
        assert.match(parsed, /auth\/token_expired/);
        assert.match(parsed, /token invalid/);
        assert.match(parsed, /hint: re-login/);
    });

    it('decideNotify 按状态变化与持续时长去重', () => {
        const healthy = { healthy: true, problems: [] };
        const problemA = { healthy: false, problems: [{ key: 'reauth-1' }] };
        const problemB = { healthy: false, problems: [{ key: 'stale' }] };

        assert.equal(decideNotify(healthy, {}).send, false);
        assert.equal(decideNotify(problemA, { signature: 'healthy' }).send, true);

        const oneHourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
        assert.equal(
            decideNotify(problemA, { signature: 'reauth-1', notifiedAt: oneHourAgo }).send,
            false,
        );

        const sevenHoursAgo = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
        assert.equal(
            decideNotify(problemA, { signature: 'reauth-1', notifiedAt: sevenHoursAgo }).send,
            true,
        );

        assert.equal(
            decideNotify(problemB, { signature: 'reauth-1', notifiedAt: oneHourAgo }).send,
            true,
        );
        assert.equal(
            decideNotify(healthy, { signature: 'reauth-1', notifiedAt: oneHourAgo }).send,
            true,
        );
    });

    it('larkCliEnv 清理宿主环境变量并补齐当前 node 目录', () => {
        const env = larkCliEnv({
            PATH: '/usr/bin:/bin',
            HERMES_HOME: path.join(WORK_ROOT, 'hermes-env'),
            OPENCLAW_HOME: path.join(WORK_ROOT, 'openclaw-env'),
            LARKSUITE_CLI_PROFILE: 'custom',
        });
        assert.equal(env.HERMES_HOME, undefined);
        assert.equal(env.OPENCLAW_HOME, undefined);
        assert.equal(env.LARKSUITE_CLI_PROFILE, undefined);
        assert.ok(env.LARKSUITE_CLI_CONFIG_DIR.endsWith(path.join('.lark-cli', 'hermes')));
        assert.equal(env.PATH.split(path.delimiter)[0], path.dirname(process.execPath));
    });
});

describe('run-sync.sh directory lock protocol', () => {
    it('锁目录已被存活进程占用时直接跳过且保留锁目录', () => {
        const dataDir = createTempDataDir('lock-active-');
        try {
            const lockDir = path.join(dataDir, 'sync.lock');
            fs.mkdirSync(lockDir, { recursive: true });
            fs.writeFileSync(path.join(lockDir, 'pid'), `${process.pid}\n`, 'utf8');

            const res = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'scripts/run-sync.sh')], {
                cwd: REPO_ROOT,
                env: {
                    ...process.env,
                    DAILYSYNC_DATA_DIR: dataDir,
                    DAILYSYNC_NODE_BIN: process.execPath,
                },
                encoding: 'utf8',
            });

            assert.equal(res.status, 0, res.stderr);
            assert.equal(fs.existsSync(lockDir), true);
            assert.equal(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8').trim(), String(process.pid));

            const logDir = path.join(dataDir, 'logs');
            const logFiles = fs.readdirSync(logDir).filter(f => f.startsWith('sync-'));
            assert.equal(logFiles.length, 1);
            const logText = fs.readFileSync(path.join(logDir, logFiles[0]), 'utf8');
            assert.match(logText, /锁目录已被占用/);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('锁目录刚创建且尚未写入 pid 时在宽限期内跳过而不误删', () => {
        const dataDir = createTempDataDir('lock-grace-');
        try {
            const lockDir = path.join(dataDir, 'sync.lock');
            fs.mkdirSync(lockDir, { recursive: true });

            const res = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'scripts/run-sync.sh')], {
                cwd: REPO_ROOT,
                env: {
                    ...process.env,
                    DAILYSYNC_DATA_DIR: dataDir,
                    DAILYSYNC_NODE_BIN: process.execPath,
                    DAILYSYNC_LOCK_PID_GRACE_SECONDS: '10',
                },
                encoding: 'utf8',
            });

            assert.equal(res.status, 0, res.stderr);
            assert.equal(fs.existsSync(lockDir), true);

            const logDir = path.join(dataDir, 'logs');
            const logFiles = fs.readdirSync(logDir).filter(f => f.startsWith('sync-'));
            assert.equal(logFiles.length, 1);
            const logText = fs.readFileSync(path.join(logDir, logFiles[0]), 'utf8');
            assert.match(logText, /等待写入 pid/);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('锁路径为非目录文件时拒绝执行且不删除原文件', () => {
        const dataDir = createTempDataDir('lock-invalid-');
        try {
            const lockPath = path.join(dataDir, 'sync.lock');
            fs.writeFileSync(lockPath, 'not-a-dir\n', 'utf8');

            const res = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'scripts/run-sync.sh')], {
                cwd: REPO_ROOT,
                env: {
                    ...process.env,
                    DAILYSYNC_DATA_DIR: dataDir,
                    DAILYSYNC_NODE_BIN: process.execPath,
                },
                encoding: 'utf8',
            });

            assert.equal(res.status, 1);
            assert.equal(fs.readFileSync(lockPath, 'utf8'), 'not-a-dir\n');

            const logDir = path.join(dataDir, 'logs');
            const logFiles = fs.readdirSync(logDir).filter(f => f.startsWith('sync-'));
            assert.equal(logFiles.length, 1);
            const logText = fs.readFileSync(path.join(logDir, logFiles[0]), 'utf8');
            assert.match(logText, /锁路径非法/);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('lock_age_seconds 准确计算过期锁目录年龄且不受失败的 stat -f 输出污染', () => {
        const dataDir = createTempDataDir('lock-age-');
        try {
            const lockDir = path.join(dataDir, 'sync.lock');
            fs.mkdirSync(lockDir, { recursive: true });
            const sixtySecondsAgo = new Date(Date.now() - 60_000);
            fs.utimesSync(lockDir, sixtySecondsAgo, sixtySecondsAgo);

            // 1) 系统原生 stat（macOS BSD stat 或 Linux GNU stat）
            const nativeRes = spawnSync(
                '/bin/bash',
                ['-c', 'source "$1"; lock_age_seconds', '_', path.join(REPO_ROOT, 'scripts/run-sync.sh')],
                {
                    cwd: REPO_ROOT,
                    env: {
                        ...process.env,
                        DAILYSYNC_DATA_DIR: dataDir,
                    },
                    encoding: 'utf8',
                },
            );
            assert.equal(nativeRes.status, 0, nativeRes.stderr);
            const nativeAge = Number(nativeRes.stdout.trim());
            assert.ok(Number.isFinite(nativeAge) && nativeAge >= 55 && nativeAge <= 75, `unexpected native age: ${nativeRes.stdout}`);

            // 2) GNU stat 行为：stat -f %m 会打印文件系统信息并返回非零，再由 stat -c %Y 返回真实 mtime
            const binDir = path.join(dataDir, 'gnu-stat-bin');
            fs.mkdirSync(binDir, { recursive: true });
            const gnuStatShim = path.join(binDir, 'stat');
            fs.writeFileSync(
                gnuStatShim,
                [
                    '#!/bin/bash',
                    'if [ "${1:-}" = "-f" ]; then',
                    '    echo "  File: \\"${3:-}\\""',
                    '    echo "    ID: 0        Namelen: 255     Type: ext4"',
                    '    echo "stat: cannot read file system information for \'%m\': No such file or directory" >&2',
                    '    exit 1',
                    'fi',
                    'if [ "${1:-}" = "-c" ] && [ "${2:-}" = "%Y" ]; then',
                    `    exec "${process.execPath}" -e 'console.log(Math.floor(require("fs").statSync(process.argv[1]).mtimeMs / 1000))' "$3"`,
                    'fi',
                    'exit 1',
                ].join('\n') + '\n',
                { mode: 0o755 },
            );

            const gnuRes = spawnSync(
                '/bin/bash',
                ['-c', 'source "$1"; lock_age_seconds', '_', path.join(REPO_ROOT, 'scripts/run-sync.sh')],
                {
                    cwd: REPO_ROOT,
                    env: {
                        ...process.env,
                        PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
                        DAILYSYNC_DATA_DIR: dataDir,
                    },
                    encoding: 'utf8',
                },
            );
            assert.equal(gnuRes.status, 0, gnuRes.stderr);
            const gnuAge = Number(gnuRes.stdout.trim());
            assert.ok(Number.isFinite(gnuAge) && gnuAge >= 55 && gnuAge <= 75, `unexpected gnu age: ${gnuRes.stdout}`);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
