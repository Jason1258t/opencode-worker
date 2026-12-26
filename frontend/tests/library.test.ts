import { expect, test } from 'vitest'
import {
  connection,
  observation,
  reference,
  settings,
  summarize,
  validAddress,
  type Observation,
} from '../src/library'
const item = {
  id: 'primary',
  name: 'Main',
  keyRef: 'env:FS_MODEL_DEMO',
  revision: 4,
  baseUrl: 'https://gateway.example/v1',
  format: 'openai-responses' as const,
  model: 'coder',
  enabled: true,
  harnesses: ['opencode'],
}
test('only environment references and approved connection fields cross the boundary', () => {
  expect(connection(item).harnesses).toEqual(['opencode'])
  const payload = settings(item)
  expect(payload).not.toHaveProperty('harnesses')
  expect(payload).not.toHaveProperty('id')
  for (const keyRef of ['plain-text', 'env:', 'env:42', 'env:KEY\n', 'env:A=B', 'env:KEY xyz']) {
    expect(reference.test(keyRef)).toBe(false)
    expect(() => connection({ ...item, keyRef })).toThrow()
  }
})
test('addresses respect format paths and loopback exceptions', () => {
  for (const address of [
    'http://localhost:9000/v1',
    'http://[::1]:8282/v1',
    'http://127.0.0.2/v1',
    'https://gateway.example/foo/v1',
  ]) {
    expect(validAddress(address, 'openai-chat')).toBe(true)
    expect(validAddress(address, 'anthropic-messages')).toBe(false)
  }
  expect(validAddress('https://gateway.example', 'anthropic-messages')).toBe(true)
  for (const address of [
    'http://localhost.example/v1',
    'http://127.0.0.1.example/v1',
    'https://user:pass@gateway.example/v1',
    'https://gateway.example/v1?foo',
    'https://gateway.example/v1#foo',
    'file:///v1',
    'https://gateway.example',
  ]) {
    expect(validAddress(address, 'openai-responses')).toBe(false)
  }
})
test('unknown token use is distinct from zero and outcomes are independent', () => {
  const row: Observation = {
    model: 'example',
    harness: 'opencode',
    origin: 'live',
    requests: 1,
    calls: 3,
    errors: 2,
    ttftP95Ms: null,
    outputTokens: 0,
    passed: 0,
    failed: 1,
  }
  expect(observation(row)).toEqual(row)
  expect(() => observation({ ...row, calls: -1 })).toThrow()
  expect(summarize([row]).outputTokens).toBe(0)
  expect(summarize([row, { ...row, outputTokens: null }])).toEqual({
    requests: 2,
    calls: 6,
    errors: 4,
    passed: 0,
    failed: 2,
    outputTokens: null,
  })
})
