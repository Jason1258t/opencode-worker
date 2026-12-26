import { describe, expect, it } from 'vitest'
import { inputError, profile, repositoryPage, type RepositoryProfile } from '../src/repository'

const environments = [{ id: 'dev', name: 'Linux', checks: ['tests'], routes: ['local'] }]
const saved: RepositoryProfile = {
  projectId: 'site',
  repository: 'local:site',
  branch: 'feat/rework',
  environment: 'dev',
  check: 'tests',
  route: 'local',
  paths: ['site/index.html'],
  timeoutSeconds: 30,
  state: 'ready',
  deliveryBranch: 'work',
  commit: 'a'.repeat(40),
}
describe('repository profiles', () => {
  it('accepts inclusive limits and operator-controlled HTTPS hosts', () => {
    expect(inputError(saved, environments)).toBeUndefined()
    expect(
      inputError(
        {
          ...saved,
          projectId: 'a'.repeat(41),
          repository: 'https://git.example.org/group/team/repo.git',
          timeoutSeconds: 900,
          paths: Array.from({ length: 64 }, (_, i) => 'src/' + i + '.txt'),
        },
        environments,
      ),
    ).toBeUndefined()
  })
  it.each([
    { projectId: 'Site' },
    { projectId: 'a'.repeat(42) },
    { branch: '-target' },
    { branch: '../main' },
    { branch: 'refs/heads/main' },
    { repository: 'local:../demo' },
    { repository: 'https://user:password@github.com/me/site' },
    { repository: 'https://github.com/me/site?token=x' },
    { repository: 'ssh://git@github.com/me/site.git' },
    { repository: '/tmp/site' },
    { repository: 'https://github.com/../site' },
    { timeoutSeconds: 29 },
    { timeoutSeconds: 900.1 },
    { timeoutSeconds: 30.5 },
    { environment: 'other' },
    { route: 'missing' },
    { check: 'arbitrary command' },
    { paths: [] },
    { paths: ['same', 'same'] },
    { paths: ['../secret'] },
    { paths: ['src/./test'] },
    { paths: ['/tmp/site'] },
    { paths: ['src/*'] },
    { paths: Array.from({ length: 65 }, (_, i) => String(i)) },
  ])('rejects invalid input %j', (patch) => {
    expect(inputError({ ...saved, ...patch }, environments)).toBeTruthy()
  })
  it('requires an unambiguous immutable binding with matching fields', () => {
    expect(repositoryPage({ environments, items: [saved] }).items).toEqual([saved])
    expect(() => repositoryPage({ environments, items: [saved, saved] })).toThrow()
    expect(() =>
      repositoryPage({ environments: [...environments, ...environments], items: [] }),
    ).toThrow()
    expect(() => profile({ ...saved, commit: 'a'.repeat(39) })).toThrow()
    expect(() => profile({ ...saved, deliveryBranch: 'main' } as unknown as RepositoryProfile)).toThrow()
    expect(() => profile({ ...saved, branch: 'different' }, saved)).toThrow()
    expect(() => profile({ ...saved, paths: ['another'] }, saved)).toThrow()
  })
})
