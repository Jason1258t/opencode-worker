import { describe, expect, it } from 'vitest'
import {
  inputError,
  profile,
  pullRequestUrl,
  repositoryPage,
  type RepositoryProfile,
} from '../src/repository'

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

describe('private access, delivery and optimistic updates', () => {
  const repository = 'https://github.com/acme/private.git'
  const accesses = [{ id: 'ci', repository, canPublish: true }]
  const base = { ...saved, repository, accessId: 'ci', remoteBranch: 'forge/tests' }
  it('pins permissions to the selected source', () => {
    expect(inputError(base, environments, accesses)).toBeUndefined()
    expect(
      inputError({ ...base, repository: 'https://github.com/acme/other.git' }, environments, accesses),
    ).toBeTruthy()
    expect(inputError(base, environments, [{ ...accesses[0], canPublish: false }])).toBeTruthy()
    expect(inputError({ ...base, accessId: undefined })).toBeTruthy()
    expect(inputError({ ...base, branch: base.remoteBranch })).toBeTruthy()
    expect(() =>
      repositoryPage({ environments, items: [], accesses: [...accesses, ...accesses] }),
    ).toThrow()
    expect(() =>
      repositoryPage({
        environments,
        items: [],
        accesses: [{ ...accesses[0], repository: 'https://secret@github.com/acme/private.git' }],
      }),
    ).toThrow()
  })
  it.each([
    'main',
    'forge/',
    'forge/-x',
    'forge/.lock',
    'forge/../topic',
    'forge/topic.lock',
    'forge/topic//x',
    'forge/' + 'x'.repeat(195),
  ])('rejects unsafe head %s', (remoteBranch) => {
    expect(inputError({ ...base, remoteBranch })).toBeTruthy()
  })
  it('requires matching exact new revision, access and head', () => {
    const expected = { ...base, revision: 4 }
    const result = { ...base, revision: 5 }
    expect(profile(result, expected)).toBe(result)
    for (const patch of [
      { revision: 4 },
      { revision: 6 },
      { revision: 0 },
      { revision: 1.5 },
      { revision: undefined },
      { accessId: 'other' },
      { remoteBranch: 'forge/other' },
    ]) {
      expect(() => profile({ ...result, ...patch }, expected)).toThrow()
    }
  })
  it('links only confirmed PR receipts with a safe URL and commit', () => {
    const url = 'https://github.com/acme/repo/pull/42'
    const receipt = {
      operationId: 'op',
      kind: 'pr',
      status: 'confirmed',
      evidence: url + ' ' + saved.commit,
    } as const
    expect(pullRequestUrl(receipt)).toBe(url)
    expect(pullRequestUrl({ ...receipt, status: 'unknown' })).toBeUndefined()
    expect(pullRequestUrl({ ...receipt, kind: 'other' })).toBeUndefined()
    for (const evidence of [
      url,
      'https://github.com.evil/acme/repo/pull/42 ' + saved.commit,
      'https://github.com/acme/../pull/42 ' + saved.commit,
      receipt.evidence + '?token=redacted',
    ]) {
      expect(pullRequestUrl({ ...receipt, evidence })).toBeUndefined()
    }
  })
})
