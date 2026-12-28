const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    activityFingerprint,
    isDuplicateUploadError,
} = require('../dist/utils/garmin_cn');
const {
    isAuthFailure,
    isTransientNetworkMessage,
} = require('../dist/utils/garmin_common');

describe('activityFingerprint', () => {
    it('优先使用 startTimeGMT 并规范化时间、时长和距离', () => {
        const fp = activityFingerprint({
            startTimeGMT: '2026-12-28T06:15:30.000Z',
            startTimeLocal: '2026-12-28 14:15:30',
            duration: 1820.6,
            distance: 5012.4,
        });
        assert.equal(fp, '2026-12-28 06:15:30|1821|5012');
    });

    it('跨时区活动具有相同 GMT 时间时生成一致指纹', () => {
        const cn = activityFingerprint({
            startTimeGMT: '2026-12-28 01:00:00',
            startTimeLocal: '2026-12-28 09:00:00',
            duration: 2400,
            distance: 10000,
        });
        const global = activityFingerprint({
            startTimeGMT: '2026-12-28T01:00:00.0',
            startTimeLocal: '2026-12-27 20:00:00',
            duration: 2400.2,
            distance: 9999.8,
        });
        assert.equal(cn, global);
    });

    it('缺少 startTimeGMT 时回退到 startTimeLocal，缺失数值按 0 处理', () => {
        const fp = activityFingerprint({
            startTimeLocal: '2026-12-28 08:30:00',
        });
        assert.equal(fp, '2026-12-28 08:30:00|0|0');
    });

    it('同名但时长或距离不同的活动生成不同指纹', () => {
        const a = activityFingerprint({
            activityName: 'Morning Run',
            startTimeGMT: '2026-12-28 00:00:00',
            duration: 1800,
            distance: 5000,
        });
        const b = activityFingerprint({
            activityName: 'Morning Run',
            startTimeGMT: '2026-12-28 00:00:00',
            duration: 1800,
            distance: 5200,
        });
        assert.notEqual(a, b);
    });
});

describe('isDuplicateUploadError', () => {
    it('识别 HTTP 409 状态码', () => {
        assert.equal(isDuplicateUploadError({ response: { status: 409 } }), true);
        assert.equal(isDuplicateUploadError({ status: 409 }), true);
    });

    it('识别错误消息与响应体中的重复上传提示', () => {
        assert.equal(isDuplicateUploadError(new Error('Duplicate Activity.')), true);
        assert.equal(isDuplicateUploadError(new Error('Activity already exists on Garmin')), true);
        assert.equal(isDuplicateUploadError(new Error('Request failed with status code 409')), true);
        assert.equal(
            isDuplicateUploadError({
                message: 'upload failed',
                response: {
                    status: 400,
                    data: {
                        detailedImportResult: {
                            failures: [{ messages: [{ content: 'Duplicate Activity.' }] }],
                        },
                    },
                },
            }),
            true,
        );
    });

    it('排除非重复上传错误与空输入', () => {
        assert.equal(isDuplicateUploadError({ response: { status: 500 }, message: 'Internal Server Error' }), false);
        assert.equal(isDuplicateUploadError(new Error('Network error or unknown error occurred')), false);
        assert.equal(isDuplicateUploadError(null), false);
        assert.equal(isDuplicateUploadError(undefined), false);
    });
});

describe('isAuthFailure', () => {
    it('识别 401 状态码与明确认证失效消息', () => {
        assert.equal(isAuthFailure({ response: { status: 401 } }), true);
        assert.equal(isAuthFailure({ status: 401 }), true);
        assert.equal(isAuthFailure(new Error('No OAuth2 token available')), true);
        assert.equal(isAuthFailure(new Error('缺少刷新令牌')), true);
        assert.equal(isAuthFailure(new Error('账户已锁定')), true);
        assert.equal(isAuthFailure(new Error('Account is locked by Garmin')), true);
        assert.equal(isAuthFailure(new Error('Request failed with status 401 Unauthorized')), true);
        assert.equal(isAuthFailure(new Error('invalid_token: access denied')), true);
        assert.equal(isAuthFailure(new Error('OAuth token has expired')), true);
        assert.equal(isAuthFailure(new Error('佳明中国区登录失败')), true);
    });

    it('刻意排除 HTTP 403、429 与 5xx 错误', () => {
        assert.equal(isAuthFailure({ response: { status: 403 }, message: 'Request failed with status code 403' }), false);
        assert.equal(isAuthFailure({ response: { status: 429 }, message: 'Too Many Requests' }), false);
        assert.equal(isAuthFailure({ response: { status: 503 }, message: 'Service Unavailable' }), false);
    });

    it('排除网络错误码与库压平的网络错误消息', () => {
        for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED']) {
            assert.equal(isAuthFailure({ code, message: `socket error ${code}` }), false);
        }
        assert.equal(isAuthFailure(new Error('Network error or unknown error occurred')), false);
        assert.equal(isAuthFailure(new Error('Request Timeout: > 30000 ms')), false);
        assert.equal(isAuthFailure(null), false);
    });
});

describe('isTransientNetworkMessage', () => {
    it('识别库压平的网络层与超时错误文案', () => {
        assert.equal(isTransientNetworkMessage('Network error or unknown error occurred'), true);
        assert.equal(isTransientNetworkMessage('Error: Network error or unknown error occurred while fetching'), true);
        assert.equal(isTransientNetworkMessage('Request Timeout: > 30000 ms'), true);
    });

    it('不将认证错误或普通业务错误识别为临时网络错误', () => {
        assert.equal(isTransientNetworkMessage('No OAuth2 token available'), false);
        assert.equal(isTransientNetworkMessage('REAUTH_REQUIRED: token 已失效'), false);
        assert.equal(isTransientNetworkMessage('HTTP 401 Unauthorized'), false);
        assert.equal(isTransientNetworkMessage(''), false);
    });
});
