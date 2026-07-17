import assert from 'node:assert/strict';
import { it } from 'node:test';

import { LifecycleGuard } from '../src/lifecycleGuard';

it('invalidates an asynchronous start generation when stopped', () => {
  const lifecycle = new LifecycleGuard();
  const starting = lifecycle.begin();
  assert.equal(lifecycle.isCurrent(starting), true);
  lifecycle.stop();
  assert.equal(lifecycle.isCurrent(starting), false);
});

it('does not revive an older generation after a later start', () => {
  const lifecycle = new LifecycleGuard();
  const first = lifecycle.begin();
  lifecycle.stop();
  const second = lifecycle.begin();
  assert.equal(lifecycle.isCurrent(first), false);
  assert.equal(lifecycle.isCurrent(second), true);
});
