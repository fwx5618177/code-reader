import assert from 'node:assert/strict';

export const aiContext = '只发送我核对的这句话。';
export const aiQuestion = '整理我核对的片段';
export const aiAnswer = '已生成的摘录';

export function respondToClipAi(response, payload, requests) {
  requests.push(payload);
  const target = { revision: 'clip-ai-fixture', label: '本机测试模型', model: 'clip-test', origin: 'http://127.0.0.1:11434' };
  if (payload.action === 'status') {
    assert.deepEqual(payload, { action: 'status' });
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ target }));
  } else {
    assert.equal(payload.action, 'generate');
    assert.equal(payload.revision, target.revision);
    assert.equal(payload.context, aiContext);
    assert.deepEqual(payload.prompts, [{ id: 'p1', question: aiQuestion }]);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: payload.id, answers: { p1: aiAnswer } }));
  }
}
