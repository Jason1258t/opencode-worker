const {
  chromium,
  expect,
} = require('../frontend/node_modules/@playwright/test')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash } = require('node:crypto')
const [dir, origin, grpc, events] = process.argv.slice(2)
const db = dir + '/stats.db'
const chain = process.env.FS_TEST_CHAIN === '1'
const long = process.env.FS_TEST_LONG === '1'
async function outer() {
  const model = await require('./model.cjs')()
  try {
    const child = spawn(dir + '/stand', [dir, 'project'], {
      stdio: 'inherit',
      env: {
        ...process.env,
        FS_FIX: 'fixture-private-key',
        FS_FIX_BASE_URL: model.url,
      },
    })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0)
    assert.equal(model.calls(), chain ? 5 : 3)
  } finally {
    model.close()
  }
}
async function browserRun(page) {
  const btn = (name) => page.getByRole('button', { name, exact: true })
  page.setDefaultTimeout(12000)
  await page.goto(origin)
  await btn('Подключения').click()
  await btn('Добавить подключение').click()
  for (const [name, value] of [
    ['Название', 'Local test'],
    ['Идентификатор', 'local'],
    ['Модель', 'fixture'],
    ['Адрес API', process.env.FS_FIX_BASE_URL],
    ['Ссылка на ключ', 'env:FS_FIX'],
  ]) {
    await page.getByLabel(name, { exact: true }).fill(value)
  }
  await btn('Сохранить').click()
  const card = page.getByRole('article', { name: 'Local test' })
  await card.getByText('Проверить каталог').click()
  await expect(card).toContainText('Проверка пройдена')
  await card.getByRole('switch').click()
  await expect(card.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  console.log('PASS library create, authenticated GET catalog, enable')
  execFileSync(dir + '/library', [
    '-db', dir + '/profiles.db', '-id', 'limited', '-key', 'add-primary',
    '-name', 'Limited', '-format', 'openai-chat', '-model', 'limited',
    '-url', process.env.FS_FIX_BASE_URL, '-key-ref', 'env:FS_FIX', '-enabled', 'save',
  ])
  await page.reload()
  await btn('Подключения').click()
  await btn('Маршруты').click()
  await btn('Добавить маршрут').click()
  const form = page.getByRole('dialog', { name: 'Новый маршрут' })
  await form.getByLabel('ID маршрута').fill('coding')
  const add = form.getByRole('combobox', { name: 'Добавить в цепочку', exact: true })
  await add.selectOption('limited')
  await add.selectOption('local')
  await form.getByRole('checkbox', { name: 'Резерв при HTTP 429' }).check()
  await form.getByLabel('Лимит вызовов').fill('3')
  await form.getByLabel('Тайм-аут, с').fill(long ? '100' : '25')
  await btn('Сохранить маршрут').click()
  await expect(page.getByRole('article', { name: 'Маршрут coding' })).toBeVisible()
  console.log('PASS saved route from Chromium through Backend')
  await btn('Задачи').click()
  await btn('Новая задача').click()
  await page.getByLabel('Название').fill('Create answer.txt containing ACCEPT')
  await page
    .getByLabel('Критерии приёмки')
    .fill('Use write in the scratch workspace')
  await btn('Создать задачу').click()
  await btn('В очередь').click()
  await expect(page.getByRole('article')).toContainText('В очереди')
  if (chain) {
    await page.reload()
    await btn('Задачи').click()
    await btn('Новая задача').click()
    await page.getByLabel('Название').fill('Extend the approved answer in followup.txt')
    await page.getByLabel('Критерии приёмки').fill('Keep the first answer and add the follow-up')
    await page.locator('summary').filter({ hasText: 'Зависимости' }).click()
    await page.getByRole('checkbox', { name: /Create answer.txt containing ACCEPT/ }).check()
    await btn('Создать задачу').click()
    await btn('В очередь').click()
    await expect(page.getByRole('article')).toContainText('Заблокировано')
    console.log('PASS dependent task blocked before delivery')
  }
  const git = (...args) =>
    execFileSync('git', ['-C', dir + '/project', ...args], {
      encoding: 'utf8',
    }).trim()
  const root = fs.realpathSync(dir)
  fs.writeFileSync(dir + '/delivery.json', JSON.stringify({
    version: 1, projectId: 'site', reviewer: 'qa', publisher: 'release',
    ...(chain ? {
      chain: { baseCommit: git('rev-parse', 'HEAD') },
      steps: [{ kind: 'merge', target: root + '/bare.git', ref: 'integration' }],
    } : {
    patch: { baseCommit: git('rev-parse', 'HEAD'), files: {
      'answer.txt': createHash('sha256').update('ACCEPT\n').digest('hex'),
    } },
    steps: [
      { kind: 'merge', target: root + '/bare.git', ref: 'integration' },
      { kind: 'branch', target: root + '/bare.git', ref: 'results/{attempt}' },
      { kind: 'release', target: root + '/bare.git', ref: 'v-{attempt}' },
      { kind: 'deploy', target: root + '/stage' },
    ],
    }),
  }))
  const cfg = dir + '/worker.yaml'
  fs.writeFileSync(
    cfg,
    `apiVersion: forge.spirits/v1
worker: {id: home, dataDir: ./data, maxContractors: 1}
tasks: {driver: postgres, dsnRef: env:FS_WORKER_DB}
history: {driver: sqlite, path: history.db}
artifacts: {driver: local, directory: artifacts}
backend:
  grpc: ${grpc}
  events: wss://${events}/internal/worker/v1/events
  caFile: ./ca.pem
  certFile: ./worker.pem
  keyRef: file:${dir}/worker.key
modules:
  - {id: contractor, enabled: true, configFile: contractor.yaml}
  - {id: delivery, enabled: true, configFile: delivery.json}
`,
  )
  const argv = [
    dir + '/harness',
    '-isolate',
    '-instructions',
    require('node:path').resolve(__dirname, '../worker/skills/contractor/SKILL.md'),
    '-binary',
    process.env.FS_OPENCODE,
    '-db',
    dir + '/profiles.db',
    '-route',
    'coding',
    '-origin',
    'demo',
    '-analytics',
    db,
  ]
  fs.writeFileSync(
    dir + '/contractor.yaml',
    `version: 1
projectId: site
repository: ./project
commit: "${git('rev-parse', 'HEAD')}"
isolation: trusted
timeoutMs: ${long ? 150000 : 90000}
paths: ${chain ? '[answer.txt, followup.txt]' : '[answer.txt]'}
argv: ${JSON.stringify(argv)}
verifyArgv: ["/usr/bin/grep", "-qx", "ACCEPT", "answer.txt"]
envAllow: [FS_FIX, FS_FIX_BASE_URL]
`,
  )
  const env = { ...process.env, FS_CONFIG: cfg }
  const start = () => spawn(dir + '/forge', ['serve'], { env, stdio: 'inherit' })
  fs.writeFileSync(dir + '/dispatch.json', JSON.stringify({
    project: 'site', contractor: 'coder', destination: 'staging',
  }))
  const startOffice = () => spawn(dir + '/dispatch', [
    '-worker', cfg, '-roster', '../worker/office/example.json',
    '-dir', dir + '/office', '-policy', dir + '/dispatch.json', '-postgres',
  ], { cwd: __dirname, stdio: 'inherit', env: {
    PATH: process.env.PATH, HOME: dir, FS_NATS_URL: process.env.FS_NATS_URL,
    FS_NATS_TOKEN: process.env.FS_NATS_TOKEN,
    FS_OFFICE_DB: 'host=' + dir + ' user=fs_office dbname=office sslmode=disable',
  } })
  const restart = process.env.FS_TEST_RESTART === '1'
  let office = restart ? undefined : startOffice()
  let worker = start()
  let stopped = once(worker, 'exit')
  try {
    const get = async (path) => {
      const r = await fetch(origin + '/api/v1' + path, {
        signal: AbortSignal.timeout(10000),
      }).catch(e => { throw new Error(`GET ${path} failed`, { cause: e }) })
      assert.equal(r.status, 200, path)
      return r.json()
    }
    const tasks = '/projects/site/tasks'
    const { items: cards } = await get(tasks)
    const task = cards.find(t => t.fields.title.startsWith('Create answer'))
    const next = cards.find(t => t.fields.title.startsWith('Extend'))
    if (chain) assert.deepEqual(next.fields.dependsOn, [task.taskId])
    let attempt
    let observed
    if (process.env.FS_TEST_PROGRESS === '1') {
      // Drop only Worker events after the harness stage has been observed.
      const snapshot = () => get('/workers/home/snapshot')
      await expect.poll(async () => {
        const { items } = await get(tasks + '/' + task.taskId + '/attempts')
        const id = items[0]?.sessionIds?.[0]
        if (!id) return false
        observed = await get('/workers/home/sessions/' + id)
        return observed.lines.at(-1)?.eventId === 'harness'
      }, { timeout: 15000, intervals: [100] }).toBe(true)
      fs.writeFileSync(dir + '/disconnect', '')
      try {
        await expect.poll(async () => {
          const { worker } = await snapshot()
          return worker.controlOnline && !worker.eventsOnline
        }, { timeout: 10000 }).toBe(true)
        await expect.poll(() => {
          const raw = execFileSync(dir + '/forge', [
            '--json', 'session', 'tail', observed.sessionId,
          ], { env, encoding: 'utf8' })
          return JSON.parse(raw).data.lines.at(-1).eventId
        }, { timeout: 30000 }).toBe('result')
      } finally {
        fs.unlinkSync(dir + '/disconnect')
      }
    }
    for (let i = 0; i < (long ? 600 : 200); i++) {
      if (worker.exitCode != null) throw Error('worker exited')
      const list = await get(tasks + '/' + task.taskId + '/attempts')
      attempt = list.items[0]
      if (attempt?.reportId && (restart || attempt.status === 'completed' || attempt.status === 'failed')) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    assert.ok(attempt?.reportId, JSON.stringify(attempt))
    if (observed) {
      const session = await get('/workers/home/sessions/' + observed.sessionId)
      assert.equal(session.resumable, false)
      assert.deepEqual(session.lines.slice(0, observed.lines.length), observed.lines)
      assert.deepEqual(session.lines.map(l => l.eventId),
        ['allocated', 'checkout', 'harness', 'package', 'verify', 'result'])
      assert.ok(!JSON.stringify(session).includes(process.env.FS_FIX))
      console.log('PASS Git progress recovered after WSS loss with stable timestamps')
    }
    const report = await get('/workers/home/reports/' + attempt.reportId)
    assert.equal(report.verification, 'passed', report.summary)
    const file = report.artifacts[0]
    assert.equal(file.sha256, report.packageId)
    const result = await fetch(
      origin + '/api/v1/workers/home/artifacts/' + file.artifactId + '/content',
    )
    const patch = Buffer.from(await result.arrayBuffer())
    assert.equal(createHash('sha256').update(patch).digest('hex'), file.sha256)
    assert.ok(patch.toString().includes('+ACCEPT'))
    assert.equal(git('status', '--porcelain'), '')
    console.log(
      'PASS PostgreSQL TaskService, Worker, OpenCode tool call, independent Git verification, patch SHA-256',
    )
    assert.ok(task.taskId && attempt.attemptId)
    const taskPath = tasks + '/' + task.taskId
    if (restart) {
      assert.equal(attempt.status, 'delivering')
      assert.equal((await get(taskPath)).status, 'running')
      assert.ok(report.receipts.every((r) => r.kind === 'other'))
      // No dispatcher was online at report time. Recover from the checkpoint
      // and leave all Office, broker and delivery transitions to the services.
      worker.kill('SIGTERM')
      assert.equal((await stopped)[0], 0)
      assert.equal((await get(taskPath)).status, 'running')
      worker = start()
      stopped = once(worker, 'exit')
      office = startOffice()
    }
    let final
    await expect.poll(async () => {
      const { items } = await get(taskPath + '/attempts')
      if (!items.length) return null
      assert.equal(items.length, 1)
      final = items[0]
      assert.equal(final.attemptId, attempt.attemptId)
      return final.status
    }, { timeout: 20000 }).toBe('completed')
    if (restart) assert.notEqual(final.reportId, attempt.reportId)
    assert.equal((await get(taskPath)).status, 'done')
    const confirmed = await get('/workers/home/reports/' + final.reportId)
    assert.equal(confirmed.packageId, file.sha256)
    assert.deepEqual(confirmed.artifacts, report.artifacts)
    const download = await fetch(origin + '/api/v1/workers/home/artifacts/' + file.artifactId + '/content')
    assert.equal(download.status, 200)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), patch)
    const bare = (ref) => execFileSync('git', ['-C', dir + '/bare.git', 'show', ref])
    if (chain) {
      const nextPath = tasks + '/' + next.taskId
      await expect.poll(async () => (await get(nextPath)).status,
        { timeout: long ? 110000 : 45000 }).toBe('done')
      // A TaskService commit can precede the final Worker snapshot. A
      // preliminary verification report has no publication receipts yet.
      let second
      await expect.poll(async () => {
        const { items: attempts } = await get(nextPath + '/attempts')
        assert.equal(attempts.length, 1)
        if (attempts[0].status !== 'completed') return false
        second = await get('/workers/home/reports/' + attempts[0].reportId)
        return second.receipts.some(r => r.kind === 'merge')
      }, { timeout: 20000 }).toBe(true)
      assert.equal(second.verification, 'passed')
      const head = 'refs/heads/integration'
      const oid = (ref) => execFileSync('git', ['-C', dir + '/bare.git', 'rev-parse', ref], { encoding: 'utf8' }).trim()
      assert.equal(oid(head + '^^'), git('rev-parse', 'HEAD'))
      assert.ok(second.summary.includes(oid(head + '^')))
      for (const [result, ref] of [[confirmed, head + '^'], [second, head]]) {
        const merges = result.receipts.filter(r => r.kind === 'merge')
        assert.equal(merges.length, 1)
        assert.equal(merges[0].status, 'confirmed')
        assert.ok(merges[0].evidence.includes(oid(ref)))
        assert.equal(bare(ref + ':answer.txt').toString(), 'ACCEPT\n')
      }
      assert.equal(bare(head + ':followup.txt').toString(), 'SECOND\n')
      await expect.poll(async () => (await get('/operations')).orders.map(o => o.state),
        { timeout: 15000 }).toEqual(Array(4).fill('approved'))
      const matrix = (await get('/model-matrix')).items
      const result = id => matrix.find(r => r.connectionId === id).inference.find(i => i.harness === 'opencode')
      assert.equal(result('limited').status, 'error')
      assert.ok(Date.parse(result('limited').retryAfter) > Date.now())
      assert.equal(result('local').status, 'success')
      console.log('PASS second launch skipped limited during 429 cooldown')
      console.log('PASS Chromium chain, two tasks and two successive commits, both confirmed automatically')
      return
    }
    assert.deepEqual(bare('refs/heads/results/' + final.attemptId + ':package.bin'), patch)
    assert.deepEqual(bare('refs/tags/v-' + final.attemptId + ':package.bin'), patch)
    assert.equal(bare('refs/heads/integration:answer.txt').toString(), 'ACCEPT\n')
    assert.deepEqual(fs.readFileSync(dir + '/stage/package.bin'), patch)
    const journal = () => JSON.parse(fs.readFileSync(dir + '/data/delivery/' +
      createHash('sha256').update('site').digest('hex') + '.json'))[final.attemptId]
    const receipts = journal().receipts.map(({ OperationID, Kind, Status, Evidence }) =>
      ({ operationId: OperationID, kind: Kind, status: Status, evidence: Evidence }))
    assert.deepEqual(receipts.map(r => r.kind), ['merge', 'branch', 'release', 'deploy'])
    assert.ok(receipts.every(r => r.status === 'confirmed' && r.evidence))
    assert.deepEqual(confirmed.receipts.filter(r => r.kind !== 'other'), receipts)
    console.log('PASS JetStream, one attempt, verified Git tree, branch, tag and stage', { restart })
    await expect.poll(async () => (await get('/operations')).orders.map(o => o.state),
      { timeout: 15000 }).toEqual(['approved', 'approved'])
    const overview = await get('/operations')
    assert.equal(overview.projectId, 'site')
    const suffix = createHash('sha256').update(final.attemptId).digest('hex').slice(0,40)
    assert.deepEqual(overview.orders.map(o => o.id), ['ship-' + suffix, 'verify-' + suffix])
    fs.writeFileSync(dir + '/verified.json', JSON.stringify({ proof: createHash('sha256').update(JSON.stringify(journal().receipts)).digest('hex') }))
    execFileSync('python3', ['-I', 'office-stats.py', dir, task.taskId, attempt.attemptId, file.sha256],
      { cwd: __dirname, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: dir } })
    assert.equal(overview.routes[0].id, 'coding')
    assert.ok(overview.routes[0].fallbackOnLimit)
    assert.ok(overview.modules.some((m) => m.id === 'contractor' && m.state === 'enabled'))
    assert.ok(!JSON.stringify(overview).includes('FS_FIX'))
    console.log('PASS approved orders, configured worker, routing and policy projection')
    await btn('Офис').click()
    const orders = page.getByRole('table', { name: 'Реестр ордеров' })
    await expect(orders).toContainText('ship')
    await expect(orders).toContainText('verify')
    await expect(orders).toContainText('Одобрен')
    await expect(page.getByText('coding', { exact: true })).toBeVisible()
    console.log('PASS real office orders and stored route in Chromium')
    const analytics = (...args) =>
      execFileSync(dir + '/stats', args, { encoding: 'utf8' })
    // The local reviewer confirmed this exact package. No score from model output.
    const verdict = {
      id: 'qa-' + file.sha256, model: 'fixture', harness: 'opencode',
      kind: 'quality', outcome: 'passed', origin: 'demo',
    }
    execFileSync(dir + '/stats', ['-db', db, 'record'], {
      input: JSON.stringify(verdict) + '\n',
    })
    analytics('-db', db, 'flush')
    analytics('-output', dir + '/panel.json', 'postgres-export')
    const { items } = await get('/analytics')
    assert.equal(items.length, 2)
    assert.ok(items.every((x) => x.origin === 'demo'))
    const primary = items.find((x) => x.model === 'limited')
    const backup = items.find((x) => x.model === 'fixture')
    assert.deepEqual([primary.requests, primary.calls, primary.errors], [2, 1, 1])
    assert.deepEqual([backup.requests, backup.calls, backup.errors, backup.passed], [0, 2, 0, 1])
    console.log('PASS first 429 → pinned backup, 2 logical requests, 3 calls, 1 independent verdict')
    await btn('Аналитика').click()
    await expect(page.getByRole('table')).toContainText('fixture')
    console.log(
      'PASS gateway → outbox → separate PostgreSQL database → Backend → Chromium',
    )
  } finally {
    if (office?.exitCode === null) {
      const closed = once(office, 'exit')
      office.kill('SIGTERM')
      await closed
    }
    if (worker.exitCode === null) worker.kill('SIGTERM')
    await stopped
  }
}
async function inner() {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    await browserRun(page)
  } catch (e) {
    console.error((await page.locator('body').innerText()).slice(0, 800))
    throw e
  } finally {
    await browser.close()
  }
}
;(origin ? inner() : outer()).catch((e) => {
  console.error(e)
  process.exitCode = 1
})
