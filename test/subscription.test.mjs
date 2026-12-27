import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeBase64IfAny,
  parseClashConfig,
  parseHeaderLines,
  parseSubscription,
} from '../src/direct/subscription.mjs';

const CLASH = `port: 7890
socks-port: 7891
mode: rule
log-level: info
proxies:
  - name: "🇭🇰 香港 01"
    type: ss
    server: hk1.example.com
    port: 443
    cipher: aes-128-gcm
    password: "pass:word"
  - name: "http-1"
    type: http
    server: 1.2.3.4
    port: 8080
    username: user
    password: p@ss
  - name: "socks-1"
    type: socks5
    server: 5.6.7.8
    port: 1080
    username: su
    password: sp
  - name: "tls-http"
    type: http
    server: 9.9.9.9
    port: 8443
    tls: true
  - name: "no-auth"
    type: socks5
    server: 10.1.1.1
    port: 1080
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - http-1
`;

test('clash：只留 http/socks5，ss 之类跳过并计数', () => {
  const result = parseClashConfig(CLASH);
  assert.deepEqual(result.proxies, [
    'http://user:p%40ss@1.2.3.4:8080',
    'socks5://su:sp@5.6.7.8:1080',
    'https://9.9.9.9:8443',
    'socks5://10.1.1.1:1080',
  ]);
  assert.deepEqual(Object.fromEntries(result.skipped), { ss: 1 });
});

test('clash：type=http + tls=true 当成 https 代理', () => {
  const { proxies } = parseClashConfig(CLASH);
  assert.ok(proxies.includes('https://9.9.9.9:8443'), 'tls: true 应该变成 https://');
});

test('clash：密码里的 @ 会被编码，不会把 URL 拆坏', () => {
  const { proxies } = parseClashConfig(CLASH);
  assert.ok(proxies.includes('http://user:p%40ss@1.2.3.4:8080'));
});

test('clash：流式写法 proxies: [{...}] 也认', () => {
  const result = parseClashConfig(
    'proxies: [{name: a, type: http, server: 1.1.1.1, port: 80}, {name: b, type: socks5, server: 2.2.2.2, port: 1080, username: u, password: p}]\n',
  );
  assert.deepEqual(result.proxies, ['http://1.1.1.1:80', 'socks5://u:p@2.2.2.2:1080']);
});

test('clash：proxy-providers 的 url 会被提取（不自己拉，交给调用方）', () => {
  const result = parseClashConfig(`proxies: []
proxy-providers:
  sub1:
    type: http
    url: https://example.com/sub.yaml
    interval: 3600
  sub2:
    type: http
    url: "https://example.com/sub2.yaml"
`);
  assert.deepEqual(result.providers, ['https://example.com/sub.yaml', 'https://example.com/sub2.yaml']);
});

test('base64：整段是 base64 的 Clash 配置能解出来', () => {
  const encoded = Buffer.from(CLASH, 'utf8').toString('base64');
  const result = parseSubscription(encoded);
  assert.equal(result.kind, 'clash+base64');
  assert.equal(result.proxies.length, 4);
  assert.deepEqual(Object.fromEntries(result.skipped), { ss: 1 });
});

test('base64：普通文本列表不会被误判', () => {
  assert.equal(decodeBase64IfAny('1.2.3.4:8080\n5.6.7.8:1080'), null);
  const result = parseSubscription('1.2.3.4:8080\nsocks5://u:p@5.6.7.8:1080\n');
  assert.equal(result.kind, 'list');
  assert.deepEqual(result.proxies, ['1.2.3.4:8080', 'socks5://u:p@5.6.7.8:1080']);
});

test('base64：不是配置的内容（比如 HTML 错误页）不会被当成订阅', () => {
  const result = parseSubscription('<html><body>403 Forbidden</body></html>');
  assert.equal(result.kind, 'unknown');
  assert.deepEqual(result.proxies, []);
});

test('请求头：每行 Name: value，注释与空行忽略', () => {
  const headers = parseHeaderLines('Authorization: Bearer abc\n\n# 注释\nX-Api-Key:k1\n');
  assert.deepEqual(headers, { Authorization: 'Bearer abc', 'X-Api-Key': 'k1' });
});

test('请求头：值里混进裸 \\r 会被拒绝（防请求头注入）', () => {
  assert.throws(() => parseHeaderLines('X-Bad: a\rb'), /控制字符/);
});

test('请求头：名字不合法会被拒绝', () => {
  assert.throws(() => parseHeaderLines('Bad Name: x'), /不合法/);
});

test('clash：缺 server/port 的坏节点被计入 invalid，不影响其它节点', () => {
  const result = parseClashConfig(`proxies:
  - name: broken
    type: http
    server: ""
    port: 0
  - name: good
    type: http
    server: 3.3.3.3
    port: 8080
`);
  assert.deepEqual(result.proxies, ['http://3.3.3.3:8080']);
  assert.equal(result.skipped.get('invalid'), 1);
});
