const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { extractTicket } = require('../dist/mfa/garmin_sso_mfa');

describe('extractTicket', () => {
    it('从重定向 URL 查询参数中提取 ticket', () => {
        assert.equal(
            extractTicket('https://sso.garmin.cn/sso/embed?ticket=ST-123456-abcdef-cas'),
            'ST-123456-abcdef-cas',
        );
        assert.equal(
            extractTicket('https://connect.garmin.cn/modern?locale=en&ticket=ST-999-xyz-cas&extra=1'),
            'ST-999-xyz-cas',
        );
        assert.equal(extractTicket('ticket=ST-plain-001-cas'), 'ST-plain-001-cas');
    });

    it('提取 ServiceTicket 参数并解码 URL 编码字符', () => {
        assert.equal(
            extractTicket('https://sso.garmin.cn/sso/embed?ServiceTicket=ST-777-cas'),
            'ST-777-cas',
        );
        assert.equal(
            extractTicket('https://sso.garmin.cn/sso/embed?ticket=ST-123%2B456-cas'),
            'ST-123+456-cas',
        );
    });

    it('从 SSO 返回 HTML 的 response_url 中提取 ticket', () => {
        const htmlDoubleQuote = `
            <script>
                var response_url = "https://sso.garmin.cn/sso/embed?clientId=GarminConnect&ticket=ST-html-001-cas";
            </script>
        `;
        const htmlSingleQuote = `
            <script>
                var response_url = 'https://sso.garmin.cn/sso/embed?ServiceTicket=ST-html-002-cas';
            </script>
        `;
        assert.equal(extractTicket(htmlDoubleQuote), 'ST-html-001-cas');
        assert.equal(extractTicket(htmlSingleQuote), 'ST-html-002-cas');
    });

    it('空字符串或不含票据的页面返回 null', () => {
        assert.equal(extractTicket(''), null);
        assert.equal(extractTicket('<html><body><form action="/sso/verifyMFA"></form></body></html>'), null);
        assert.equal(extractTicket('https://sso.garmin.cn/sso/signin?clientId=GarminConnect'), null);
    });
});
