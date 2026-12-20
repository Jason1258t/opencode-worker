import fs from 'node:fs';
import path from 'node:path';

/** Профиль выбирается только владельцем конфигурации, не текстом задачи. */
export function projectProfile(name, project = {}) {
  const profile =
    project.profile ?? (name === 'tfc-plans' ? 'site' : name === 'opencode-worker' ? 'worker' : 'preparation');
  if (!['site', 'worker', 'preparation', 'npm-library'].includes(profile))
    throw new Error(`Неизвестный профиль ${profile}`);
  if (profile === 'site' && name !== 'tfc-plans') throw new Error('Профиль site разрешён только tfc-plans');
  return profile;
}

/** Координация сдачи: права shell раннера этим флагом не меняются. */
export function automaticReleaseOwnsDelivery(name, project = {}) {
  return project.autoPushMain === true || (projectProfile(name, project) === 'site' && project.autoDeploySite === true);
}

/** Подготовка выпуска проверяет кандидата; установка production и npm publish сюда не входят. */
export function projectChecks(name, project, repo, changed = []) {
  const profile = projectProfile(name, project);
  if (profile === 'worker')
    return [
      ['npm', ['run', 'contracts'], 600000],
      ['npm', ['run', 'smoke'], 600000],
      ['node', ['check-distribution.mjs', '.'], 600000],
    ];
  if (profile === 'site')
    return [
      ['npm', ['run', 'lint'], 600000],
      ...(changed.length ? [['npx', ['prettier', '--check', ...changed], 300000]] : []),
      ['npx', ['tsc', '-b'], 600000],
    ];
  if (profile === 'npm-library')
    return [
      ['npm', ['run', 'check'], 600000],
      ['npm', ['pack', '--dry-run', '--ignore-scripts'], 600000],
    ];
  const manifest = path.join(repo, 'package.json');
  const checks = [];
  if (fs.existsSync(manifest)) {
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (pkg.scripts?.check) checks.push(['npm', ['run', 'check'], 600000]);
    else if (pkg.scripts?.lint) checks.push(['npm', ['run', 'lint'], 600000]);
  }
  // Даже bootstrap-репозиторий проверяется: изменённые JS и JSON без публикации пакета.
  for (const file of changed) {
    if (/\.(?:mjs|cjs|js)$/.test(file) && fs.existsSync(path.join(repo, file)))
      checks.push(['node', ['--check', file], 300000]);
    if (file.endsWith('.json') && fs.existsSync(path.join(repo, file)))
      JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));
  }
  checks.push(['git', ['diff', '--check', 'origin/main...HEAD'], 300000]);
  return checks;
}
