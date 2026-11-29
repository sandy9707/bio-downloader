import test from 'node:test';
import assert from 'node:assert/strict';
import { taskPhaseText, taskErrorText } from '../error-detail.mjs';

test('fixed phases distinguish waiting, receiving and typed failures', () => {
  for (const [phase, state, text] of [
    ['waiting_data', 'running', '等待文件数据'],
    ['receiving', 'running', '正在接收文件数据'],
    ['connect_timeout', 'failed', '连接阶段超时（可能包含握手）'],
    ['request_timeout', 'failed', '等待服务器响应或数据超时'],
    ['interrupted', 'failed', '下载中断，可查看任务后重试'],
  ]) {
    const task = { state, control:'continue', transfer_phase:phase };
    assert.equal(taskPhaseText(task), text);
    if (state === 'failed') assert.equal(taskErrorText(task), text);
  }
});
test('optional phase is backwards compatible and never displayed after completion', () => {
  assert.equal(taskPhaseText({ state:'running' }), '');
  assert.equal(taskPhaseText({ state:'running', transfer_phase:'https://secret.invalid' }), '');
  for (const state of ['completed','paused','cancelled','queued']) {
    assert.equal(taskPhaseText({ state, transfer_phase:'waiting_data' }), '');
    assert.equal(taskPhaseText({ state, transfer_phase:'interrupted' }), '');
  }
  assert.equal(taskErrorText({ state:'failed', error:'legacy' }), 'legacy');
});
test('HTTP refusal and rate limiting retain existing diagnosis', () => {
  for (const [status, text] of [[403,'HTTP状态：403（请求被拒绝）'],[429,'HTTP状态：429（请求受到限流）']]) {
    assert.equal(taskErrorText({ state:'failed', control:'continue', error_detail:{version:1, category:'http_status', http_status:status, transport_code:null} }), text);
  }
});
