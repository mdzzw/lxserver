import assert from 'node:assert/strict'
import test from 'node:test'
import { shouldContinueWithRecommendations } from '../src/server/integrations/miot/recommendQueue'

const base = {
  autoRecommend: true,
  hasSeed: true,
  mode: 'order' as const,
  index: 0,
  length: 1,
  nextIndex: null as number | null,
}

test('single-song search queue at the end continues with recommendations', () => {
  assert.equal(shouldContinueWithRecommendations(base), true)
})

test('a queued next song wins over recommendations', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, length: 3, nextIndex: 1 }), false)
})

test('recommendations stay off when auto recommend or seed is missing', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, autoRecommend: false }), false)
  assert.equal(shouldContinueWithRecommendations({ ...base, hasSeed: false }), false)
})

test('loop mode at queue end continues with recommendations', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, mode: 'loop', index: 4, length: 5, nextIndex: 0 }), true)
})

test('wrapping in loop mode before the queue end still advances normally', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, mode: 'loop', index: 2, length: 5, nextIndex: 3 }), false)
})

test('shuffle wrapping a single song at queue end continues with recommendations', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, mode: 'shuffle', nextIndex: 0 }), true)
})

test('shuffle mid-queue advances normally', () => {
  assert.equal(shouldContinueWithRecommendations({ ...base, mode: 'shuffle', index: 2, length: 5, nextIndex: 4 }), false)
})
