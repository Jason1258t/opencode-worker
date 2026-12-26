// Fixed local Chat Completions test double for OpenCode. No real accounts.
const http = require('node:http')
const assert = require('node:assert/strict')
module.exports = async function model() {
  let calls = 0
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-private-key')
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fixture' }] }))
      return
    }
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    let raw = ''
    for await (const buf of req) raw += buf
    const input = JSON.parse(raw)
    assert.ok(++calls <= (process.env.FS_TEST_CHAIN === '1' ? 5 : 3))
    // The second task must bypass the first route during its 429 cooldown.
    const part = calls <= 3 ? calls : calls - 2
    if (calls === 4) assert.ok(raw.includes('Extend the approved answer'))
    if (part === 1) {
      assert.equal(input.model, 'limited')
      res.writeHead(429, { 'Retry-After': '300' })
      res.end()
      return
    }
    assert.equal(input.model, 'fixture')
    assert.equal(input.stream, true)
    const edit = part === 2
    if (edit)
      assert.ok(
        input.tools.some((t) => t.function?.name === 'write'),
        JSON.stringify(input.tools.map((t) => t.function?.name)),
      )
    if (!edit)
      assert.ok(
        input.messages.some(
          (m) => m.role === 'tool' && m.tool_call_id === 'change',
        ),
      )
    if (!edit && process.env.FS_TEST_LONG === '1') {
      await new Promise((resolve) => setTimeout(resolve, 63000))
      console.log('PASS provider delayed beyond initial 60s lease')
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(delta, finish_reason = null) {
      const chunk = {
        id: 'chatcmpl-demo' + calls,
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }],
      }
      res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    }
    send({ role: 'assistant', content: edit ? 'Creating fixture' : 'LOCAL_OK' })
    if (edit)
      send({
        tool_calls: [
          {
            index: 0,
            id: 'change',
            type: 'function',
            function: {
              name: 'write',
              arguments: JSON.stringify({
                path: calls > 3 ? 'followup.txt' : 'answer.txt',
                content: calls > 3 ? 'SECOND\n' : 'ACCEPT\n',
              }),
            },
          },
        ],
      })
    send({}, edit ? 'tool_calls' : 'stop')
    res.write('data: [DONE]\n\n')
    // Some CLI clients close their HTTP stream on the terminal SSE event.
    // Keep the upstream open to exercise the gap before transport EOF.
    if (process.env.FS_TEST_DELAY_EOF === '1')
      await new Promise((resolve) => setTimeout(resolve, 1500))
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    calls: () => calls,
    close: () => server.close(),
  }
}
