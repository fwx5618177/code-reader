import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const directory = process.argv[2];
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, undefined);
    if (request.url === '/v1/chat/completions') {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        assert(bytes <= 256 * 1024);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'stream']);
      assert.equal(body.stream, false);
      assert.equal(body.model, 'clipper-fixture');
      assert.deepEqual(body.messages.map(({ role }) => role), ['system', 'user']);
      const input = JSON.parse(body.messages[1].content);
      assert.deepEqual(input.prompts, [{ id: 'p1', question: '测试问题' }]);
      assert.equal(input.context, 'x'.repeat(65_536));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ p1: '本机夹具回答' }) } }],
      }));
      return;
    }
    assert.equal(request.url, '/v1/audio/transcriptions');
    const boundary = /^multipart\/form-data; boundary=([A-Za-z0-9-]+)$/.exec(request.headers['content-type'])?.[1];
    assert(boundary);
    const expected = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nspeech-model\r\n`
        + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`),
      readFileSync(join(directory, 'source.m4a')),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const chunks = [];
    let received = 0;
    for await (const chunk of request) {
      received += chunk.length;
      assert(received <= expected.byteLength);
      chunks.push(chunk);
    }
    assert.equal(Number(request.headers['content-length']), expected.byteLength);
    assert(Buffer.concat(chunks).equals(expected));
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ text: ' 原样转写 ' }));
  } catch {
    response.writeHead(400).end();
  }
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
