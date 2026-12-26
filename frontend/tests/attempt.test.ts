import { expect, it } from 'vitest'
import fixture from '../../contracts/fixtures/panel.json'
import { reconcileAttempt, sameAttempt } from '../src/attempt'
import type { Attempt } from '../src/types'

const draft: Attempt = { ...fixture.Attempt, status: 'delivering', reportId: 'z-draft' }
const final: Attempt = { ...draft, status: 'completed', reportId: 'a-final' }

it('retains the completed report regardless of read order or opaque ID ordering', () => {
  expect(reconcileAttempt(draft, final)).toBe(final)
  expect(reconcileAttempt(final, draft)).toBe(final)
  expect(reconcileAttempt(undefined, draft)).toBe(draft)
})

it.each(['projectId', 'taskId', 'workerId', 'attemptId', 'generation', 'taskRevision'])(
  'never carries a completion across a different %s',
  (field) => {
    const next = { ...draft, [field]: field === 'generation' ? 2 : '42' }
    expect(sameAttempt(final, next)).toBe(false)
    expect(reconcileAttempt(final, next)).toBe(next)
  },
)
