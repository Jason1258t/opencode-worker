import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';

// Независимый локальный ответ модели. Не отправляет запросов провайдеру.
export async function localEditModel(workspace, key, verifyRunner = null) {
  const file = workspace + '/value.js';
  let calls = 0,
    invalid = false;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer ' + key);
      const payload = JSON.parse((await Array.fromAsync(req)).map(String).join(''));
      assert.equal(payload.model, 'auto:ocworker-free');
      const tools = payload.tools.map((t) => t.function.name);
      assert.ok(tools.includes('read') && tools.includes('write') && !tools.includes('bash'));
      if (verifyRunner) await verifyRunner();
      assert.ok(++calls <= 3);
      const tool = calls === 1 ? 'read' : 'write';
      const args = tool === 'read' ? { path: file } : { path: file, content: 'export const value = 2;' };
      if (calls === 2) assert.ok(JSON.stringify(payload.messages).includes('export const value = 1;'));
      const first =
        calls === 3
          ? { role: 'assistant', content: 'Готово.' }
          : {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'edit-' + calls,
                  type: 'function',
                  function: { name: tool, arguments: JSON.stringify(args) },
                },
              ],
            };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [i, delta] of [first, {}].entries()) {
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'local-' + calls,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: payload.model,
              choices: [{ index: 0, delta, finish_reason: i ? (calls === 3 ? 'stop' : 'tool_calls') : null }],
            }) +
            '\n\n',
        );
      }
      res.end('data: [DONE]\n\n');
    } catch {
      invalid = true;
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    key,
    url: 'http://127.0.0.1:' + server.address().port,
    finish() {
      server.closeAllConnections();
      server.close();
      assert.equal(invalid, false);
      assert.equal(calls, 3);
      return calls;
    },
  };
}
