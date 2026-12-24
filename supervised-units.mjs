import {
  ENGINEERING_PROFILE,
  validateEngineeringGitAccess,
  ENGINEERING_UNIT_RUNTIME_SECONDS,
} from './src/common/index.mjs';
import { checkLaunchRoles } from './supervised-launcher.mjs';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
const deny = () => {
  throw Error('Требуются отдельные системные роли');
};

// Только генерация статических файлов. Команда и каталоги не берутся из карточек или переменных окружения.
export function supervisedUnits({
  id,
  e,
  spec,
  roles,
  pairGid,
  readyGid,
  port,
  engineeringManifest,
  canonicalHosts = false,
}) {
  if (
    typeof canonicalHosts !== 'boolean' ||
    (canonicalHosts && e.request?.profileId !== ENGINEERING_PROFILE) ||
    !/^[a-f0-9]{64}$/.test(spec.scopeHash) ||
    !/^[a-f0-9]{32}$/.test(id) ||
    typeof id !== 'string' ||
    ![pairGid, readyGid, port].every((x) => Number.isSafeInteger(x) && x > 0) ||
    port < 1024 ||
    port > 65535
  )
    deny();
  checkLaunchRoles(roles, { scopeHash: spec.scopeHash, e, spec });
  const runnerGid = spec.documents.runnerGid;
  if (new Set([runnerGid, pairGid, readyGid, roles.controlGid, e.supervisorControlGid, e.witnessReadGid]).size !== 6)
    deny();
  const root = '/var/lib/ocw-supervised/' + id;
  const out = {};
  function unit(
    role,
    uid,
    command,
    { gid, groups = [], paths = [], secrets = [], options = [], net = false, once = false } = {},
  ) {
    const name = 'ocw-' + role + '-' + id + '.service';
    out[name] = [
      '[Service]',
      'Type=' + (once ? 'oneshot' : 'exec'),
      'User=' + uid,
      ...(gid ? ['Group=' + gid] : []),
      ...(groups.length ? ['SupplementaryGroups=' + groups.join(' ')] : []),
      'ExecStart=/usr/bin/node /opt/opencode-worker/' + command,
      'DynamicUser=no',
      'NoNewPrivileges=yes',
      'RestrictSUIDSGID=yes',
      'PrivateDevices=yes',
      'PrivateTmp=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'ProtectKernelModules=yes',
      'ProtectKernelTunables=yes',
      'ProtectControlGroups=yes',
      'RestrictNamespaces=yes',
      'UMask=0077',
      'KillMode=control-group',
      'Restart=no',
      'TimeoutStopSec=15',
      'UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH SSH_AUTH_SOCK TFC_PACK_URL TFC_PACK_TOKEN OCW_TOKEN',
      ...(net ? [] : ['PrivateNetwork=yes']),
      ...(canonicalHosts && ['admission', 'pair', 'gate', 'engineering-prepare', 'engineering-execute'].includes(role)
        ? ['BindReadOnlyPaths=/etc/ocw-direct/hosts:/etc/hosts']
        : []),
      ...(uid ? ['CapabilityBoundingSet='] : []),
      ...paths.map((x) => 'ReadWritePaths=' + root + '/' + x),
      ...secrets.map((x) => 'LoadCredential=' + x + ':/etc/ocw-supervised/' + id + '/' + role + '/' + x),
      ...options,
      '',
    ].join('\n');
  }
  unit('supervised', e.runnerUid, 'supervised-documents.mjs ' + id, {
    gid: runnerGid,
    paths: ['runner'],
    secrets: ['inference'],
    options: [
      'RemainAfterExit=yes',
      'ProtectProc=invisible',
      'RestrictAddressFamilies=AF_UNIX AF_INET',
      'InaccessiblePaths=-/run/user -/run/dbus -/run/docker.sock -/run/ocw-updater -/run/ocw-screenshot -/var/lib/ocworker -/var/lib/ocw-daily-inbox -/etc/ocw-supervised',
      'TasksMax=64',
      'MemoryMax=512M',
      'CPUQuota=100%',
      'RuntimeMaxSec=' + (e.request?.profileId === ENGINEERING_PROFILE ? ENGINEERING_UNIT_RUNTIME_SECONDS : 180),
    ],
  });
  unit('broker', 0, 'supervised-broker-cli.mjs serve ' + id, { options: ['ReadWritePaths=/var/lib/ocw-supervised'] });
  unit('observer', 0, 'supervised-reservation-observer.mjs serve ' + id, {
    options: ['ReadWritePaths=/var/lib/ocw-supervised'],
  });
  unit('witness', e.witnessUid, 'supervised-watch.mjs ' + id, { groups: [e.witnessReadGid], paths: ['witness'] });
  unit('pair', e.witnessUid, 'supervised-pair.mjs ' + id + ' 127.0.0.1 ' + port, {
    net: true,
    groups: [pairGid, e.witnessReadGid],
    secrets: ['bridge-cert', 'bridge-ca', 'bridge-key', 'pair-key'],
  });
  unit('admission', roles.admissionUid, 'supervised-launcher.mjs ' + id, {
    net: true,
    groups: [roles.controlGid],
    paths: ['admission'],
    secrets: ['admission-token'],
  });
  for (const op of ['enroll', 'serve']) {
    const role = op === 'serve' ? 'gate' : 'enroll';
    unit(role, spec.gateUid, 'supervised-gate-service.mjs ' + op + ' ' + id, {
      once: op === 'enroll',
      net: op === 'serve',
      groups: [runnerGid, readyGid],
      paths: ['model-private', 'model', 'gate-status'],
      options: [
        'LoadCredential=inference:/etc/ocw-supervised/' + id + '/supervised/inference',
        'LoadCredential=upstream:/etc/ocw-supervised/' + id + '/gate/upstream',
        ...(spec.descriptor?.model?.startsWith('sybil/')
          ? ['ReadWritePaths=/var/lib/ocw-supervised/sybil-account']
          : []),
        ...(op === 'serve' ? ['EnvironmentFile=/etc/ocw-supervised/' + id + '/gate/proxy.env'] : []),
      ],
    });
  }
  for (const action of ['approve', 'check', 'witness']) {
    const operator = action === 'approve';
    unit(
      'review-' + action,
      operator ? roles.operatorUid : roles.effectUid,
      'supervised-review.mjs ' + action + ' ' + id,
      {
        once: true,
        options: [
          'LoadCredential=pair-key:/etc/ocw-supervised/' + id + '/' + (operator ? 'operator' : 'effect') + '/pair-key',
          'StandardOutput=truncate:/run/ocw-supervised/' + id + '/' + action + '.json',
          'StandardError=journal',
        ],
      },
    );
  }
  if (e.request?.profileId === ENGINEERING_PROFILE) {
    const m = engineeringManifest;
    if (
      !m ||
      m.scopeHash !== spec.scopeHash ||
      ![m.semanticUid, m.semanticGid, m.testGid].every((x) => Number.isSafeInteger(x) && x > 0) ||
      [
        e.controllerUid,
        e.runnerUid,
        e.witnessUid,
        roles.admissionUid,
        roles.operatorUid,
        roles.effectUid,
        spec.gateUid,
      ].includes(m.semanticUid) ||
      new Set([
        runnerGid,
        pairGid,
        readyGid,
        roles.controlGid,
        e.supervisorControlGid,
        e.witnessReadGid,
        m.semanticGid,
        m.testGid,
      ]).size !== 8
    )
      deny();
    const ssh = validateEngineeringGitAccess(m.gitAccess, e.request.engineeringScope?.repository);
    const writerCredentials = ssh
      ? ['engineering-git-deploy-key', 'engineering-git-known-hosts']
      : ['engineering-git-token'];
    const readerCredentials = ssh ? [] : ['engineering-git-token'];
    const command = (action) => 'src/app/engineering-delivery.mjs ' + action + ' ' + id;
    const output = (action) => [
      'StandardOutput=truncate:/run/ocw-supervised/' + id + '/engineering-' + action + '.json',
      'StandardError=journal',
    ];
    unit('engineering-semantic', 0, command('serve-semantic'), {
      paths: ['engineering-semantic', 'engineering-test-jobs'],
      secrets: ['semantic-key'],
    });
    unit('engineering-attest', roles.effectUid, command('serve-attest'), {
      groups: [m.semanticGid],
      net: true,
      paths: ['engineering-reader', 'engineering-attest'],
      secrets: [...readerCredentials, 'pair-key'],
    });
    unit('engineering-no-effect', roles.effectUid, command('no-effect'), {
      once: true,
      net: true,
      paths: ['engineering-reader'],
      options: [
        ...[...readerCredentials, 'pair-key'].map(
          (name) => 'LoadCredential=' + name + ':/etc/ocw-supervised/' + id + '/engineering-attest/' + name,
        ),
        ...output('no-effect'),
        'TimeoutStartSec=45',
      ],
    });
    unit('engineering-ready', roles.effectUid, command('ready'), {
      once: true,
      groups: [m.semanticGid],
      net: true,
      paths: ['engineering-reader'],
      secrets: [...readerCredentials, 'pair-key'],
      options: output('ready'),
    });
    for (const action of ['ready-writer', 'prepare', 'execute'])
      unit('engineering-' + action, e.controllerUid, command(action), {
        once: true,
        groups: [m.semanticGid, e.supervisorControlGid],
        net: true,
        paths: ['engineering-writer'],
        secrets: [...writerCredentials, 'pair-key', ...(action === 'ready-writer' ? [] : ['controller-token'])],
        options: [...output(action), 'TimeoutStartSec=180'],
      });
  } else if (engineeringManifest !== undefined) deny();
  return out;
}
// Единственная системная служба на обе линии. Старый user unit останавливают до запуска.
export function supervisedControllerUnit(lanes) {
  if (!Array.isArray(lanes) || lanes.length < 1 || lanes.length > 2) deny();
  const [a, b] = lanes;
  for (const lane of lanes) supervisedUnits(lane);
  if (
    b &&
    (a.id === b.id || a.e.controllerUid !== b.e.controllerUid || a.e.runnerUid === b.e.runnerUid || a.port === b.port)
  )
    deny();
  const groups = new Set(
    lanes.flatMap((x) => [x.e.supervisorControlGid, x.e.witnessReadGid, x.roles.controlGid, x.readyGid, x.pairGid]),
  );
  if (lanes.some((l) => l.engineeringManifest)) {
    if (
      lanes.some((l) => !l.engineeringManifest) ||
      (b && a.engineeringManifest.semanticUid === b.engineeringManifest.semanticUid)
    )
      deny();
    const semanticGroups = lanes.flatMap((l) => [l.engineeringManifest.semanticGid, l.engineeringManifest.testGid]);
    if (
      new Set(semanticGroups).size !== semanticGroups.length ||
      semanticGroups.some((g) => groups.has(g) || lanes.some((l) => l.spec.documents.runnerGid === g))
    )
      deny();
    for (const l of lanes)
      for (const peer of lanes)
        if (
          [
            peer.e.controllerUid,
            peer.e.runnerUid,
            peer.e.witnessUid,
            peer.roles.admissionUid,
            peer.roles.operatorUid,
            peer.roles.effectUid,
            peer.spec.gateUid,
          ].includes(l.engineeringManifest.semanticUid)
        )
          deny();
  }
  for (const x of lanes) {
    if (groups.has(x.spec.documents.runnerGid)) deny();
    for (const y of lanes)
      if (
        [y.roles.admissionUid, y.roles.effectUid, y.roles.operatorUid, y.e.witnessUid, y.spec.gateUid].includes(
          x.e.runnerUid,
        )
      )
        deny();
  }
  return [
    '[Unit]',
    'After=network-online.target',
    '[Service]',
    'Type=exec',
    'User=' + a.e.controllerUid,
    'SupplementaryGroups=' + [...groups].join(' '),
    'Environment=HOME=/var/lib/ocworker/agent',
    'Environment=XDG_RUNTIME_DIR=/run/user/' + a.e.controllerUid,
    'ExecStartPre=/bin/sh -ec \'test "$$(/usr/bin/systemctl --user show ocw.service -p ActiveState --value)" = inactive\'',
    'Environment=PATH=/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin',
    'Environment=OCW_SUPERVISED_POOL_FILE=/var/lib/ocw-supervised/pool.json',
    'LoadCredential=controller-token:/etc/ocw-supervised/controller/controller-token',
    'LoadCredential=pair-key:/etc/ocw-supervised/controller/pair-key',
    'ExecStart=/usr/bin/node /opt/opencode-worker/serve.mjs /var/lib/ocworker/agent/.config/ocw/config.json',
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'UMask=0077',
    'KillMode=control-group',
    'Restart=no',
    'TimeoutStopSec=30',
    'MemoryHigh=384M',
    'MemoryMax=512M',
    'CPUQuota=50%',
    'IOWeight=10',
    '',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    console.log(
      JSON.stringify(
        Array.isArray(input) ? { 'ocw-controller.service': supervisedControllerUnit(input) } : supervisedUnits(input),
      ),
    );
  } catch {
    console.error('Не подтверждены параметры служб');
    process.exitCode = 78;
  }
}
