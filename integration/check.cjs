const { chromium, expect } = require('../frontend/node_modules/@playwright/test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { once } = require('node:events')
const [dir, origin, grpc, events] = process.argv.slice(2)
const bin = dir + '/forge'
const env = { ...process.env, FS_CONFIG: dir + '/worker.yaml' }
const worker = '/workers/home'
const tasks = '/projects/site/tasks'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let child
function start() {
  child = spawn(bin, ['serve'], { env, stdio: 'inherit' })
}
function cli(...args) {
  return JSON.parse(
    execFileSync(bin, ['--json', ...args], { env, timeout: 5000 }),
  ).data
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const stopped = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      assert.deepEqual(await stopped, [0, null])
    } finally {
      clearTimeout(timer)
    }
  }
}
async function api(path, body, key, status = 200) {
  const headers = { origin }
  if (key) headers['Idempotency-Key'] = key
  if (body) headers['Content-Type'] = 'application/json'
  const r = await fetch(origin + '/api/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
  const data = await r.json()
  assert.equal(r.status, status, path + ' ' + JSON.stringify(data))
  return data
}
async function wait(path, good) {
  let last
  const end = Date.now() + 18000
  while (Date.now() < end) {
    if (child && child.exitCode !== null)
      throw Error('worker exited ' + child.exitCode)
    last = await api(path)
    if (good(last)) return last
    await delay(100)
  }
  throw Error(path + ' timeout ' + JSON.stringify(last))
}
async function command(action, epoch) {
  const path = worker + '/commands'
  const send = () => api(path, { action, expectedEpoch: epoch }, action, 202)
  const { commandId } = await send()
  await wait(path + '/' + commandId, (c) => c.status === 'applied')
  assert.equal((await send()).commandId, commandId)
  return commandId
}
async function run(page) {
  fs.writeFileSync(
    env.FS_CONFIG,
    fs
      .readFileSync('../worker/config/local.yaml', 'utf8')
      .replace('initiallyPaused: false', 'initiallyPaused: true')
      .replace(
        'modules: []',
        `modules:
  - id: demo
    enabled: true
    configFile: demo.yaml
backend:
  grpc: ${grpc}
  events: wss://${events}/internal/worker/v1/events
  caFile: ./ca.pem
  certFile: ./worker.pem
  keyRef: file:${dir}/worker.key`,
      ),
  )
  fs.writeFileSync(
    dir + '/demo.yaml',
    'version: 1\ndurationMs: 6500\nunknownDelivery: true\n',
  )
  cli('config', 'validate')
  page.setDefaultTimeout(7500)
  await page.goto(origin)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('Новая задача').click()
  await page.getByLabel('Название').fill('Integration')
  await page.getByLabel('Критерии приёмки').fill('Verify')
  await button('Создать задачу').click()
  await page.getByText('Verify').first().waitFor()
  const blank = await api(
    tasks,
    { title: '  ', description: '', criteria: [], dependsOn: [] },
    'blank',
    400,
  )
  assert.equal(blank.code, 'invalid_request')
  const rejected = await api(
    tasks,
    {
      title: 'Invalid dependency',
      description: '',
      criteria: [],
      dependsOn: ['missing'],
    },
    'bad-dependency',
    422,
  )
  assert.equal(rejected.code, 'invalid_dependency')
  const { items } = await api(tasks)
  assert.equal(items.length, 1)
  const path = tasks + '/' + items[0].taskId
  const other = await page.context().newPage()
  other.setDefaultTimeout(7500)
  await other.goto(origin)
  for (const tab of [page, other]) {
    await tab.getByRole('button', { name: 'Изменить', exact: true }).click()
    await tab.getByLabel('Описание').fill(tab === page ? 'edited' : 'stale')
  }
  await button('Сохранить').click()
  await page.getByText('edited', { exact: true }).first().waitFor()
  const conflict = other.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().endsWith(path),
  )
  await other.getByRole('button', { name: 'Сохранить', exact: true }).click()
  const response412 = await conflict
  assert.equal(response412.status(), 412)
  assert.equal((await response412.json()).code, 'revision_conflict')
  await other
    .getByText(/Карточка изменилась/)
    .first()
    .waitFor()
  assert.equal(await other.getByLabel('Описание').inputValue(), 'stale')
  await other.close()
  const enqueue = () => api(path + '/queue', { expectedRevision: '2' }, 'queue')
  for (const item of await Promise.all([enqueue(), enqueue()]))
    assert.equal(item.generation, 1)
  assert.equal((await api(path)).revision, '3')
  console.log(
    'PASS offline create, validation 400/422, two-tab conflict 412, double queue',
  )
  start()
  const snap = worker + '/snapshot'
  const online = (s) => s.worker.controlOnline && s.worker.eventsOnline
  await wait('/workers', (p) => p.items.length === 1)
  const { worker: w } = await wait(snap, (s) => online(s) && s.worker.paused)
  console.log('PASS mTLS control + events')
  await command('resume', w.epoch)
  const attempts = path + '/attempts'
  const {
    items: [a],
  } = await wait(attempts, (p) => p.items[0]?.sessionIds?.length)
  const session = worker + '/sessions/' + a.sessionIds[0]
  const first = await wait(session, (s) => s.lines[0]?.revision === '1')
  await page.getByText(first.lines[0].text, { exact: false }).first().waitFor()
  const last = await wait(session, (s) => s.lines[0]?.revision === '2')
  assert.equal(last.lines.length, 1)
  assert.equal(first.lines[0].eventId, last.lines[0].eventId)
  const result = await wait(attempts, (p) => p.items[0]?.reportId)
  assert.equal(result.items.length, 1)
  const id = result.items[0].reportId
  const report = await api(worker + '/reports/' + id)
  assert.equal(
    report.receipts.find((x) => x.kind === 'branch').status,
    'unknown',
  )
  const art = report.artifacts[0]
  const response = await fetch(
    origin + '/api/v1' + worker + '/artifacts/' + art.artifactId + '/content',
  )
  assert.equal(response.status, 200)
  assert.equal(
    createHash('sha256')
      .update(Buffer.from(await response.arrayBuffer()))
      .digest('hex'),
    art.sha256,
  )
  assert.equal(
    cli('attempt', 'list', 'site', items[0].taskId)[0].attemptId,
    a.attemptId,
  )
  assert.equal(cli('report', 'show', id).artifacts[0].sha256, art.sha256)
  assert.equal(
    cli('session', 'tail', a.sessionIds[0]).lines[0].text,
    last.lines[0].text,
  )
  console.log(
    'PASS single attempt, revisions 1/2, CLI, report, SHA-256, unknown delivery',
  )
  // The live view unmounts while the archive snapshot is being fetched.
  await page.getByText('Архив сессии').waitFor()
  const rows = page.getByRole('list', { name: 'Транскрипт' }).locator('li')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText([last.lines[0].text])
  await button('Отчёт').click()
  await page.getByText('Не подтверждено').first().waitFor()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button').filter({ hasText: art.name }).click(),
  ])
  assert.equal(
    createHash('sha256')
      .update(fs.readFileSync(await download.path()))
      .digest('hex'),
    art.sha256,
  )
  console.log('PASS browser transcript, receipts and download')
  fs.writeFileSync(dir + '/disconnect', '')
  await wait(snap, (s) => s.worker.controlOnline && !s.worker.eventsOnline)
  const pause = await command('pause', w.epoch)
  assert.equal(cli('status').paused, true)
  fs.unlinkSync(dir + '/disconnect')
  await wait(snap, (s) => online(s) && s.worker.paused)
  console.log('PASS WSS loss, gRPC pause, WSS recovery')
  const repeat = (action, key) =>
    api(worker + '/commands', { action, expectedEpoch: w.epoch }, key, 202)
  const resume = await repeat('resume', 'resume-again')
  await wait(
    worker + '/commands/' + resume.commandId,
    (c) => c.status === 'applied',
  )
  assert.equal(cli('status').paused, false)
  fs.writeFileSync(dir + '/hold-ack', '')
  const lost = await repeat('pause', 'lost-reply')
  for (let i = 0; i < 30 && !cli('status').paused; i++) await delay(80)
  assert.equal(cli('status').paused, true)
  const before = cli('command', 'show', lost.commandId)
  assert.equal(
    (await api(worker + '/commands/' + lost.commandId)).status,
    'pending',
  )
  await stop()
  fs.unlinkSync(dir + '/hold-ack')
  start()
  await wait(
    snap,
    (s) => online(s) && s.worker.epoch !== w.epoch && s.worker.paused,
  )
  await wait(
    worker + '/commands/' + lost.commandId,
    (c) => c.status === 'applied',
  )
  assert.equal((await repeat('pause', 'lost-reply')).commandId, lost.commandId)
  assert.deepEqual(cli('command', 'show', lost.commandId), before)
  console.log(
    'PASS lost gRPC receipt recovered by Lookup with immutable local record',
  )
  assert.equal((await api(worker + '/commands/' + pause)).status, 'applied')
  assert.equal((await api(attempts)).items.length, 1)
  assert.equal(
    cli('report', 'show', id).receipts.find((x) => x.kind === 'branch').status,
    'unknown',
  )
  assert.equal(
    (
      await api(
        worker + '/commands',
        { action: 'resume', expectedEpoch: w.epoch },
        'expired',
        409,
      )
    ).code,
    'stale_epoch',
  )
  console.log('PASS restart, pause, report, stale epoch fenced')
}
async function main() {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  })
  const page = await ctx.newPage()
  try {
    await run(page)
  } catch (e) {
    console.error(e)
    console.error((await page.locator('body').innerText()).slice(0, 1200))
    throw e
  } finally {
    await browser.close()
    await stop()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
