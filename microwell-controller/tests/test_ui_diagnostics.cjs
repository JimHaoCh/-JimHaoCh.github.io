'use strict';
// Runs the real UI handlers with fake HTTP responses; never opens a serial port.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');

async function setup(responder) {
  const app = createApp({ protocol: 'http:' });
  await app.ready;
  app.change('pump-port', 'COM4');
  app.document.querySelector('input[name="bus-mode"][value="isolated"]').checked = true;
  app.context.fetch = async (url, request) => {
    app.requests.push([url, request]);
    if (url === '/api/info') return { ok: true, status: 200, json: async () => ({ token: 'test-token' }) };
    return responder(url, request);
  };
  return app;
}
async function clickAsync(app, id) {
  const event = app.fire(app.$(id), 'click');
  await Promise.all(event.pending);
}
const response = (status, value) => ({ status, ok: status < 400, json: async () => value });

test('COM aliases with equal addresses block serial diagnostics after cached startup check', async () => {
  const app = await setup(() => { throw new Error('must not send'); });
  app.change('valve-port', 'com4');
  await clickAsync(app, 'probe-pump');
  assert.deepEqual(app.requests.map(([path])=>path), ['/api/run-status']);
  assert.match(app.$('notice').textContent, /回覆衝突/);
});

test('read-only probe includes the session token and preserves raw diagnostic values', async () => {
  const app = await setup((url, request) => {
    assert.equal(url, '/api/probe');
    assert.equal(request.headers['X-Microwell-Token'], 'test-token');
    assert.equal(JSON.parse(request.body).device, 'pump');
    return response(200, { hardware_execution_ready: false, registers: { '0x001D': 512 } });
  });
  await clickAsync(app, 'probe-pump');
  assert.equal(app.requests.length, 3);
  assert.match(app.$('diagnostic-output').textContent, /0x001D/);
  assert.equal(app.getState().running, false);
});

test('STOP identity failure says no stop write was sent', async () => {
  const app = await setup(() => response(503, { error: 'wrong device', command_may_have_executed: false, physical_stop_confirmed: false }));
  await clickAsync(app, 'stop-pump');
  assert.match(app.$('notice').textContent, /未送出停止寫入/);
  assert.doesNotMatch(app.$('notice').textContent, /可能已收到/);
  assert.equal(app.requests.filter(item => item[0] === '/api/stop').length, 1);
});

test('lost STOP reply remains uncertain and is not retried', async () => {
  const app = await setup(() => response(503, { error: 'ACK lost', command_may_have_executed: true, physical_stop_confirmed: false }));
  await clickAsync(app, 'stop-pump');
  assert.match(app.$('notice').textContent, /可能已收到/);
  assert.match(app.$('notice').textContent, /未自動重送/);
  assert.match(app.$('diagnostic-output').textContent, /command_may_have_executed/);
  assert.equal(app.requests.filter(item => item[0] === '/api/stop').length, 1);
});

test('server rejection and successful ACK are distinguished from a physical stop', async () => {
  const rejected = await setup(() => response(403, { error: 'session expired' }));
  await clickAsync(rejected, 'stop-pump');
  assert.match(rejected.$('notice').textContent, /請求未被服務接受/);
  const acknowledged = await setup(() => response(200, { command_acknowledged: true, physical_stop_confirmed: false }));
  await clickAsync(acknowledged, 'stop-pump');
  assert.match(acknowledged.$('notice').textContent, /機械停止仍未確認/);
  assert.doesNotMatch(acknowledged.$('notice').textContent, /已取得停止確認/);
});

test('in-flight diagnostics lock settings and block timeline start', async () => {
  let resolveReply;
  const app = await setup(() => new Promise(resolve => { resolveReply = resolve; }));
  const event = app.fire(app.$('probe-pump'), 'click');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveReply, 'function');
  assert.equal(app.$('pump-port').disabled, true);
  assert.equal(app.$('port-name-1').disabled, true);
  assert.equal(app.$('run-simulation').disabled, true);
  app.change('pump-port', 'COM9');
  assert.equal(app.getProject().hardware.pump.port, 'COM4');
  resolveReply(response(200, { hardware_execution_ready: false }));
  await Promise.all(event.pending);
  assert.equal(app.$('pump-port').disabled, false);
});
