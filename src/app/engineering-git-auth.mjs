import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GITHUB_ENGINEERING_HOST_LINE, validateEngineeringGitAccess } from '../common/index.mjs';
const deny = () => {
  throw Error('Engineering Git authentication held');
};
const hash = (v, encoding = 'hex') => createHash('sha256').update(v).digest(encoding);

// Fixed local derivation. No private bytes or key fingerprint output are emitted
// by this process, even on malformed/encrypted keys. Owner can use the separate
// provisioning checker to compare public metadata prior to this service.
export async function verifyEngineeringDeployKey(path, expected, run) {
  let publicKey;
  try {
    const result = await run('/usr/bin/ssh-keygen', ['-y', '-P', '', '-f', path], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      timeout: 5000,
      allowFailure: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.code !== 0 || result.timedOut || Buffer.byteLength(result.stdout) > 8192) deny();
    publicKey = result.stdout.trim();
  } catch {
    deny();
  }
  const m = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(publicKey);
  if (!m || hash(Buffer.from(m[1], 'base64'), 'base64').replace(/=+$/, '') !== expected) deny();
}

// readCredential validates ownership, no symlink, regular file, nlink, mode.
// The paths are supplied only by the caller's validated systemd credential dir.
export async function engineeringGitAuth({ repository, access, readOnly, readCredential, credentialPath, run }) {
  const alternate = validateEngineeringGitAccess(access, repository);
  const remote = 'https://github.com/' + repository + '.git';
  const config = {
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.followRedirects',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'http.sslVerify',
    GIT_CONFIG_VALUE_1: 'true',
  };
  if (!alternate) {
    const credential = readCredential('engineering-git-token');
    if (!/^[A-Za-z0-9_-]{20,300}$/.test(credential)) deny();
    return {
      remote,
      env: {
        ...config,
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_2: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_2: 'Authorization: Basic ' + Buffer.from('x-access-token:' + credential).toString('base64'),
      },
    };
  }
  if (readOnly)
    return {
      remote,
      env: {
        ...config,
        GIT_CONFIG_COUNT: '5',
        GIT_CONFIG_KEY_2: 'credential.helper',
        GIT_CONFIG_VALUE_2: '',
        GIT_CONFIG_KEY_3: 'http.extraHeader',
        GIT_CONFIG_VALUE_3: '',
        GIT_CONFIG_KEY_4: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_4: '',
      },
    };
  // Do not export the private bytes via environment; ssh reads the protected file.
  const key = credentialPath('engineering-git-deploy-key');
  const hosts = credentialPath('engineering-git-known-hosts');
  if (
    !/^\/run\/credentials\/ocw-engineering-(ready-writer|prepare|execute)-[a-f0-9]{32}\.service\/engineering-git-deploy-key$/.test(
      key,
    ) ||
    hosts !== key.replace(/engineering-git-deploy-key$/, 'engineering-git-known-hosts') ||
    !readFileSync(hosts).equals(Buffer.from(GITHUB_ENGINEERING_HOST_LINE))
  )
    deny();
  await verifyEngineeringDeployKey(key, alternate.keyFingerprint, run);
  return {
    remote: 'ssh://git@github.com/' + repository + '.git',
    env: {
      GIT_ALLOW_PROTOCOL: 'ssh',
      GIT_SSH_VARIANT: 'ssh',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'protocol.ext.allow',
      GIT_CONFIG_VALUE_0: 'never',
      GIT_CONFIG_KEY_1: 'core.sshCommand',
      GIT_CONFIG_VALUE_1: '/usr/bin/false',
      // Fixed ASCII paths checked above. GIT_SSH_COMMAND has precedence over
      // core.sshCommand, while the repository adapter verifies the effective URL.
      GIT_SSH_COMMAND:
        '/usr/bin/ssh -F /dev/null -i ' +
        key +
        ' -o UserKnownHostsFile=' +
        hosts +
        ' -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519' +
        ' -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o CertificateFile=none -o ProxyCommand=none' +
        ' -o ProxyJump=none -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes' +
        ' -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o ConnectTimeout=5',
    },
  };
}
