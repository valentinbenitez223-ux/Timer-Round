/**
 * Pure Node.js DOM-free Deterministic Test Suite for Timer Round Engine.
 * Verifies that core timer logic, monotonic clock, state machine transitions,
 * multi-phase catch-up, session recovery projection, and concurrency guards
 * operate independently of the DOM using simulated clocks (0ms real sleep).
 */
'use strict';

const assert = require('node:assert/strict');
const tr = require('./app.js');

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

test('1. Core engine loads and operates without window or document (DOM-free)', () => {
  assert.equal(typeof document, 'undefined');
  assert.equal(typeof tr.clock.setFakeClock, 'function');
  assert.equal(typeof tr.engine.stepSessionPhase, 'function');
  assert.equal(typeof tr.engine.projectRunningSnapshot, 'function');
});

test('2. Explicit state machine enforces valid phase transitions', () => {
  const { isValidPhaseTransition } = tr.engine;
  assert.equal(isValidPhaseTransition('idle', 'prep'), true);
  assert.equal(isValidPhaseTransition('idle', 'work'), true);
  assert.equal(isValidPhaseTransition('idle', 'rest'), false);
  assert.equal(isValidPhaseTransition('idle', 'cooldown'), false);
  assert.equal(isValidPhaseTransition('prep', 'work'), true);
  assert.equal(isValidPhaseTransition('prep', 'finished'), false);
  assert.equal(isValidPhaseTransition('work', 'rest'), true);
  assert.equal(isValidPhaseTransition('work', 'cooldown'), true);
  assert.equal(isValidPhaseTransition('work', 'finished'), true);
  assert.equal(isValidPhaseTransition('rest', 'work'), true);
  assert.equal(isValidPhaseTransition('rest', 'finished'), false);
  assert.equal(isValidPhaseTransition('cooldown', 'finished'), true);
});

test('3. Monotonic clock immunity: wall-clock NTP jumps (+/- 1 hour) cause 0ms timer drift', () => {
  const state = tr.getState();
  const clock = tr.clock.setFakeClock(1_700_000_000_000, 50_000);
  try {
    state.preferences.preparation = false;
    state.preferences.cooldownSeconds = 0;
    tr.actions.setMode('focus');
    tr.actions.updateSetting('focus.minutes', 1);
    tr.actions.updateSetting('focus.seconds', 0);

    tr.actions.startOrResume();
    assert.equal(state.session.running, true);
    assert.equal(state.session.phase, 'work');
    assert.equal(state.session.remainingMs, 60_000);

    // Advance 15s normally
    clock.advance(15_000);
    tr.actions.tick();
    assert.equal(state.session.remainingMs, 45_000);

    // Simulate OS NTP jumping wall clock +1 hour forward and -2 hours backward while monotonic clock advances 5s
    clock.advanceWallOnly(3_600_000);
    clock.advance(2_000);
    tr.actions.tick();
    assert.equal(state.session.remainingMs, 43_000);

    clock.advanceWallOnly(-7_200_000);
    clock.advance(3_000);
    tr.actions.tick();
    assert.equal(state.session.remainingMs, 40_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('4. Start and natural completion of single round with prep and cooldown', () => {
  const state = tr.getState();
  const clock = tr.clock.setFakeClock(2_000_000_000_000, 10_000);
  try {
    state.preferences.preparation = true;
    state.preferences.prepSeconds = 5;
    state.preferences.cooldownSeconds = 30;
    tr.actions.setMode('focus');
    tr.actions.updateSetting('focus.minutes', 0);
    tr.actions.updateSetting('focus.seconds', 25);

    tr.actions.startOrResume();
    assert.equal(state.session.phase, 'prep');
    assert.equal(state.session.remainingMs, 5_000);

    // Complete prep (must NOT count into elapsedMs)
    clock.advance(5_000);
    tr.actions.tick();
    assert.equal(state.session.phase, 'work');
    assert.equal(state.session.elapsedMs, 0);
    assert.equal(state.session.remainingMs, 25_000);

    // Complete work -> enters cooldown
    clock.advance(25_000);
    tr.actions.tick();
    assert.equal(state.session.phase, 'cooldown');
    assert.equal(state.session.elapsedMs, 25_000);
    assert.equal(state.session.remainingMs, 30_000);

    // Complete cooldown -> finished without double-counting
    clock.advance(30_000);
    tr.actions.tick();
    assert.equal(state.session.phase, 'finished');
    assert.equal(state.session.completed, true);
    assert.equal(state.session.elapsedMs, 55_000);
    assert.equal(state.session.effectiveDurationMs, 55_000);
    assert.equal(state.history[0].durationMs, 55_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('5. Consecutive multi-round sequence preserves exact phase boundaries without drift', () => {
  const state = tr.getState();
  const clock = tr.clock.setFakeClock(2_100_000_000_000, 20_000);
  try {
    state.preferences.preparation = false;
    state.preferences.cooldownSeconds = 0;
    tr.actions.setMode('tabata');
    tr.actions.updateSetting('tabata.work', 20);
    tr.actions.updateSetting('tabata.rest', 10);
    tr.actions.updateSetting('tabata.rounds', 3);

    tr.actions.startOrResume();
    // Simulate jittery callbacks (e.g. +20317ms, +9812ms, etc.)
    clock.advance(20_317);
    tr.actions.tick();
    assert.equal(state.session.phase, 'rest');
    assert.equal(state.session.round, 1);
    // Boundary was 20,000, so 317ms already elapsed into 10,000ms rest -> 9,683ms remaining!
    assert.equal(state.session.remainingMs, 9_683);
    assert.equal(state.session.elapsedMs, 20_000);

    clock.advance(9_683);
    tr.actions.tick();
    assert.equal(state.session.phase, 'work');
    assert.equal(state.session.round, 2);
    assert.equal(state.session.remainingMs, 20_000);
    assert.equal(state.session.elapsedMs, 30_000);

    // Advance remaining 50s across R2 work (20s) + R2 rest (10s) + R3 work (20s)
    clock.advance(50_000);
    tr.actions.tick();
    assert.equal(state.session.phase, 'finished');
    assert.equal(state.session.effectiveDurationMs, 80_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('6. Pause, long idle pause, and resume preserve exact sub-second remainingMs', () => {
  const state = tr.getState();
  const clock = tr.clock.setFakeClock(2_200_000_000_000, 1_000);
  try {
    state.preferences.preparation = false;
    state.preferences.cooldownSeconds = 0;
    tr.actions.setMode('emom');
    tr.actions.updateSetting('emom.interval', 60);
    tr.actions.updateSetting('emom.rounds', 2);

    tr.actions.startOrResume();
    clock.advance(17_420);
    tr.actions.pauseSession();
    assert.equal(state.session.paused, true);
    assert.equal(state.session.running, false);
    assert.equal(state.session.remainingMs, 42_580);

    // Stay paused for 10 minutes — remainingMs must not move
    clock.advance(600_000);
    tr.actions.tick();
    assert.equal(state.session.remainingMs, 42_580);

    // Resume and advance 12,580ms -> exact 30,000ms left
    tr.actions.startOrResume();
    clock.advance(12_580);
    tr.actions.tick();
    assert.equal(state.session.running, true);
    assert.equal(state.session.remainingMs, 30_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('7. Reset mid-phase and rapid start/pause/skip/reset/start interactions leave no stale timers', async () => {
  const state = tr.getState();
  const clock = tr.clock.setFakeClock(2_300_000_000_000, 5_000);
  try {
    state.preferences.preparation = false;
    tr.actions.setMode('tabata');
    tr.actions.updateSetting('tabata.work', 15);
    tr.actions.updateSetting('tabata.rest', 5);
    tr.actions.updateSetting('tabata.rounds', 4);

    tr.actions.startOrResume();
    const firstSessionId = state.session.sessionId;
    clock.advance(4_000);
    tr.actions.skipCurrentPhase();
    tr.actions.pauseSession();
    tr.actions.startOrResume();
    tr.actions.resetSession();

    assert.equal(state.session.phase, 'idle');
    assert.equal(state.session.running, false);

    // Immediately start a brand new session
    tr.actions.startOrResume();
    const secondSessionId = state.session.sessionId;
    assert.notEqual(secondSessionId, firstSessionId);
    assert.equal(state.session.round, 1);
    assert.equal(state.session.phase, 'work');
    assert.equal(state.session.remainingMs, 15_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('8. Zero-duration guard and boundary values reject invalid starts cleanly', () => {
  const state = tr.getState();
  try {
    tr.actions.resetSession();
    tr.actions.setMode('focus');
    state.settings.focus = { minutes: 0, seconds: 0 };
    tr.actions.startOrResume();
    assert.equal(state.session.running, false);
    assert.equal(state.session.phase, 'idle');

    // Minimum valid 1 second starts and completes cleanly
    state.settings.focus = { minutes: 0, seconds: 1 };
    const clock = tr.clock.setFakeClock(2_400_000_000_000, 1_000);
    state.preferences.preparation = false;
    state.preferences.cooldownSeconds = 0;
    tr.actions.startOrResume();
    assert.equal(state.session.running, true);
    assert.equal(state.session.remainingMs, 1_000);
    clock.advance(1_000);
    tr.actions.tick();
    assert.equal(state.session.phase, 'finished');
    assert.equal(state.session.effectiveDurationMs, 1_000);
  } finally {
    tr.actions.resetSession();
    tr.clock.restoreClock();
  }
});

test('9. Session recovery differentiates ACTIVE running session vs PAUSED session and prevents phantom sessions', () => {
  const { sanitizeRecoverySnapshot, projectRunningSnapshot } = tr.engine;
  const tSave = 3_000_000_000_000;

  // A: Running session saved at R1 work with 15s left; reopened 22s later -> must be in R1 rest with 3s left (NOT obsolete 15s!)
  const runningSnap = sanitizeRecoverySnapshot({
    savedAt: tSave,
    wasRunning: true,
    cooldownSeconds: 0,
    plan: { mode: 'tabata', durationMs: 80_000, workMs: 20_000, restMs: 10_000, rounds: 3 },
    phase: 'work',
    round: 1,
    durationMs: 20_000,
    remainingMs: 15_000,
    elapsedMs: 0
  }, tSave + 22_000);

  assert.ok(runningSnap);
  const projected = projectRunningSnapshot(runningSnap, tSave + 22_000);
  assert.equal(projected.completed, false);
  assert.equal(projected.phase, 'rest');
  assert.equal(projected.round, 1);
  assert.equal(projected.elapsedMs, 20_000);
  assert.equal(projected.remainingMs, 3_000);

  // B: Running session reopened 5 minutes later (after entire 80s plan finished) -> completed = true (prevents phantom session!)
  const expiredProjected = projectRunningSnapshot(runningSnap, tSave + 300_000);
  assert.equal(expiredProjected.completed, true);
  assert.equal(expiredProjected.phase, 'finished');
  assert.equal(expiredProjected.elapsedMs, 80_000);

  // C: Corrupt / malformed recovery data rejected safely
  assert.equal(sanitizeRecoverySnapshot(null), null);
  assert.equal(sanitizeRecoverySnapshot({ savedAt: 'bad', plan: {} }), null);
  assert.equal(sanitizeRecoverySnapshot({ savedAt: tSave, plan: { mode: 'invalid' }, remainingMs: 5000, durationMs: 5000 }), null);
  assert.equal(sanitizeRecoverySnapshot({ savedAt: tSave, plan: { mode: 'tabata' }, remainingMs: -10, durationMs: 20000 }), null);
});

(async () => {
  let passed = 0;
  let failed = 0;
  console.log('--- NODE DOM-FREE ENGINE DETERMINISTIC SUITE ---');
  for (const s of suites) {
    try {
      await s.fn();
      passed += 1;
      console.log(`✅ PASS: ${s.name}`);
    } catch (err) {
      failed += 1;
      console.error(`❌ FAIL: ${s.name}\n   ${err && err.stack ? err.stack : err}`);
    }
  }
  console.log(`Result: ${passed}/${suites.length} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
})();
