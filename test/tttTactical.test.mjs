import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, '..');
const Engine = require(path.join(PLUGIN_DIR, 'ui', 'engine.js'));
const Voice = require(path.join(PLUGIN_DIR, 'ui', 'voice.js'));
const DirectConnect = require(path.join(PLUGIN_DIR, 'ui', 'directConnect.js'));

test('Engine: Roster mode matches Zwift IDs and names without hard-coded FS assumptions', () => {
  const tracker = Engine.createRuntimeTracker();
  const cfg = Engine.sanitizeConfig({
    teamName: 'Velocity Racing',
    targetTeamSize: 4,
    rosterMode: 'roster',
    rosterEntries: ['1002', 'Clara K.'],
    targetWkg: 4.2,
  });

  const telemetry = {
    timestamp: 100000,
    watching: {
      id: 1001,
      fullName: 'Alice V.',
      weightKg: 60,
      state: { power: 252, speed: 42.5, grade: 0, draft: 0 },
    },
    nearby: [
      { athleteId: 1002, fullName: 'Bob R.', gapSec: 0.4, speedKmh: 42.4, powerW: 240, wkg: 3.8 },
      { athleteId: 1003, fullName: 'Clara K.', gapSec: 0.8, speedKmh: 42.2, powerW: 230, wkg: 3.7 },
      { athleteId: 9999, fullName: '(FS) Random Rider', gapSec: 0.3, speedKmh: 42.5, powerW: 250, wkg: 4.0 },
    ],
  };

  const snap = Engine.evaluateDashboard(telemetry, cfg, tracker, 100000);
  assert.equal(snap.overview.teamName, 'Velocity Racing');
  assert.equal(snap.overview.activeRiderCount, 3);
  assert.equal(snap.overview.confirmedCount, 3);
  assert.equal(snap.leaderboard.some((r) => r.name.includes('Random Rider')), false);
});

test('Engine: Auto-Pack distinguishes inferred membership and supports solo Zwifters', () => {
  const tracker = Engine.createRuntimeTracker();
  const cfg = Engine.sanitizeConfig({ rosterMode: 'auto', targetTeamSize: 4 });

  // Solo case
  const soloSnap = Engine.evaluateDashboard(
    {
      timestamp: 50000,
      watching: { id: 1, fullName: 'Solo Rider', weightKg: 70, state: { power: 280, speed: 40, grade: 0 } },
      nearby: [],
    },
    cfg,
    tracker,
    50000,
  );
  assert.equal(soloSnap.overview.overallStatus, 'SOLO');
  assert.equal(soloSnap.tactical.code, 'SOLO_PACE');
  assert.equal(soloSnap.tactical.confidence, 'LOW');

  // Nearby pack case (inferred, not confirmed)
  const packSnap = Engine.evaluateDashboard(
    {
      timestamp: 55000,
      watching: { id: 1, fullName: 'Solo Rider', weightKg: 70, state: { power: 280, speed: 40, grade: 0 } },
      nearby: [{ athleteId: 2, fullName: 'Pack Rider', gapSec: 0.5, speedKmh: 40, powerW: 260, wkg: 3.7 }],
    },
    cfg,
    tracker,
    55000,
  );
  assert.equal(packSnap.leaderboard.find((r) => r.id === 2).membership, 'inferred');
});

test('Engine: Gap trends (OPENING/CLOSING/STABLE), dropped riders, and alert throttling', () => {
  const tracker = Engine.createRuntimeTracker();
  const cfg = Engine.sanitizeConfig({
    rosterMode: 'tag',
    clubTag: '[V]',
    targetTeamSize: 6,
    dropGapSec: 3.5,
    riskGapSec: 1.5,
    alertCooldownSec: 15,
    alertsEnabled: true,
  });

  const makeTel = (ts, gap2) => ({
    timestamp: ts,
    watching: { id: 1, fullName: '[V] Lead', weightKg: 70, state: { power: 280, speed: 42, grade: 0 } },
    nearby: [{ athleteId: 2, fullName: '[V] Tail', gapSec: gap2, speedKmh: 41, powerW: 250, wkg: 3.5 }],
  });

  // t=1000: gap 0.8s
  Engine.evaluateDashboard(makeTel(1000, 0.8), cfg, tracker, 1000);
  // t=5000: gap 4.0s -> OPENING + dropped + alert emitted
  const s2 = Engine.evaluateDashboard(makeTel(5000, 4.0), cfg, tracker, 5000);
  assert.equal(s2.leaderboard[1].status, 'dropped');
  assert.equal(s2.leaderboard[1].gapTrend, 'OPENING');
  assert.equal(s2.tactical.code, 'REGROUP');
  assert.equal(s2.pendingAlerts.length, 1);

  // t=8000 (within 15s cooldown): alert must be throttled
  const s3 = Engine.evaluateDashboard(makeTel(8000, 4.2), cfg, tracker, 8000);
  assert.equal(s3.pendingAlerts.length, 0);

  // t=22000 (past 15s cooldown): alert fires again
  const s4 = Engine.evaluateDashboard(makeTel(22000, 4.5), cfg, tracker, 22000);
  assert.equal(s4.pendingAlerts.length, 1);
});

test('Engine: Missing & stale telemetry handled honestly without fabrication', () => {
  const tracker = Engine.createRuntimeTracker();
  const cfg = Engine.sanitizeConfig({});

  // Missing rider metrics
  const missingSnap = Engine.evaluateDashboard(
    {
      timestamp: 10000,
      watching: { id: 10, fullName: '', weightKg: null, state: {} },
      nearby: [{ athleteId: 20, fullName: '' }],
    },
    cfg,
    tracker,
    10000,
  );
  assert.equal(missingSnap.overview.teamAvgPowerW, null);
  assert.equal(missingSnap.overview.teamAvgWkg, null);
  assert.equal(missingSnap.leaderboard[0].name, 'Rider #10');

  // Stale telemetry (>15s old)
  const staleSnap = Engine.evaluateDashboard(
    {
      timestamp: 10000,
      watching: { id: 10, fullName: 'Test', weightKg: 70, state: { power: 300, speed: 40 } },
      nearby: [],
    },
    cfg,
    tracker,
    30000,
  );
  assert.equal(staleSnap.staleTelemetry, true);
  assert.equal(staleSnap.tactical.code, 'GATHER_DATA');
  assert.equal(staleSnap.tactical.confidence, 'LOW');
});

test('Phase 6D.3B: VoiceManager handles categories, duplicate suppression, cooldowns, priority interruption, silence, and unsupported speech', () => {
  const spoken = [];
  let cancelled = 0;
  let pendingEnd = null;
  const mockAdapter = {
    supported: true,
    getVoices: () => [{ name: 'Mock Voice', lang: 'en-US' }],
    speak: (text, opts, onDone) => {
      spoken.push({ text, rate: opts.rate, volume: opts.volume, voiceName: opts.voiceName });
      pendingEnd = onDone;
      return true;
    },
    cancel: () => {
      cancelled += 1;
      pendingEnd = null;
    },
  };

  const vm = Voice.createVoiceManager(mockAdapter);
  const cfg = Voice.sanitizeVoiceConfig({
    voiceEnabled: true,
    voiceName: 'Mock Voice',
    voiceRate: 1.2,
    voiceVolume: 0.8,
    voiceCooldownSec: 10,
  });

  // 1. Disabled -> speaks nothing
  assert.equal(vm.enqueue({ category: 'pull', text: 'Alex on front', priority: Voice.PRIORITY.NORMAL }, { ...cfg, voiceEnabled: false }, 1000), false);
  assert.equal(spoken.length, 0);

  // 2. Normal announcement + duplicate suppression + cooldown
  assert.equal(vm.enqueue({ category: 'pull', text: 'Alex on front', priority: Voice.PRIORITY.NORMAL }, cfg, 1000), true);
  assert.equal(vm.enqueue({ category: 'pull', text: 'Alex on front', priority: Voice.PRIORITY.NORMAL }, cfg, 3000), false); // duplicate
  assert.equal(vm.enqueue({ category: 'pull', text: 'Jordan on front', priority: Voice.PRIORITY.NORMAL }, cfg, 5000), false); // cooldown

  // 3. CRITICAL priority interrupts active speech and clears routine queue
  assert.equal(vm.enqueue({ category: 'dropped', text: 'Liam dropped from pack', priority: Voice.PRIORITY.CRITICAL }, cfg, 6000), true);
  assert.equal(cancelled, 1);
  assert.equal(spoken.at(-1).text, 'Liam dropped from pack');

  // 4. Silence immediately clears queue and cancels speech
  vm.silence();
  assert.equal(cancelled, 2);
  assert.equal(vm.getState().queueLength, 0);

  // 5. Stale telemetry suppressed in evaluateAndAnnounce
  const staleRes = vm.evaluateAndAnnounce({ staleTelemetry: true, overview: { overallStatus: 'WAITING' } }, null, cfg, 20000);
  assert.equal(staleRes.length, 0);

  // 6. Unsupported speech degrades safely
  const unsupportedVm = Voice.createVoiceManager({ supported: false, getVoices: () => [], speak: () => false, cancel: () => {} });
  assert.equal(unsupportedVm.getState().supported, false);
  assert.equal(unsupportedVm.enqueue({ category: 'event', text: 'Test', priority: Voice.PRIORITY.NORMAL }, cfg, 1000), false);
});

test('TTT Tactical Assistant Direct Connect: room validation, host ownership, stale peers, callouts, TTT_SYNC, and teardown', () => {
  // 1. Room code sanitization and validation
  assert.equal(DirectConnect.sanitizeRoomCode(' ttt-ab12-cd34 '), 'TTT-AB12-CD34');
  assert.equal(DirectConnect.isValidRoomCode('TTT-AB12-CD34'), true);
  assert.equal(DirectConnect.isValidRoomCode('ab'), false);
  assert.equal(DirectConnect.isValidRoomCode('***'), false);
  assert.equal(DirectConnect.sanitizeRole('chaser'), 'chaser');
  assert.equal(DirectConnect.sanitizeRole('invalid'), 'target');

  // 2. Host-owned room detection (read-only access, never overrides)
  let state = DirectConnect.createDirectConnectState();
  state = DirectConnect.applySquadSnapshot(
    state,
    {
      connected: true,
      connecting: false,
      roomCode: 'HOST-ROOM-1',
      role: 'target',
      peerCount: 2,
      ownedByPlugin: false,
      latencyMs: 28,
      members: [
        {
          id: 'p1',
          name: 'Alex',
          role: 'target',
          powerW: 310,
          wkg: 4.3,
          wPrimePct: 88,
          gapSec: 0,
          callout: 'HOLD PACE',
        },
        {
          id: 'p2',
          name: 'Stefan',
          role: 'chaser',
          powerW: 340,
          wkg: 4.5,
          wPrimePct: 76,
          gapSec: 12,
          callout: 'TTT_SYNC:{"pull":60,"tgt":4.2,"scw":3}',
        },
      ],
    },
    10_000
  );
  assert.equal(state.hostOwnedActive, true);
  assert.equal(state.ownedByPlugin, false);
  assert.equal(state.members.length, 2);
  assert.equal(state.calloutFeed.length, 2);
  assert.equal(state.calloutFeed[0].isSync, true);
  assert.match(state.calloutFeed[0].text, /Pull 60s/);

  // 3. Duplicate callouts suppressed within dedupe window
  state = DirectConnect.applySquadSnapshot(
    state,
    {
      connected: true,
      roomCode: 'HOST-ROOM-1',
      ownedByPlugin: false,
      members: [{ id: 'p1', name: 'Alex', role: 'target', powerW: 310, wkg: 4.3, wPrimePct: 88, gapSec: 0, callout: 'HOLD PACE' }],
    },
    12_000
  );
  assert.equal(state.calloutFeed.length, 2);

  // 4. Disconnected snapshot clears stale peers immediately
  state = DirectConnect.applySquadSnapshot(
    state,
    {
      connected: false,
      connecting: false,
      roomCode: null,
      ownedByPlugin: false,
      members: [{ id: 'p1', name: 'Ghost', role: 'target', powerW: 200, wkg: 3.0, wPrimePct: 100, gapSec: 0 }],
    },
    15_000
  );
  assert.equal(state.connected, false);
  assert.equal(state.members.length, 0);
  assert.equal(state.peerCount, 0);

  // 5. Malformed and prototype-pollution TTT_SYNC payloads rejected safely
  assert.equal(DirectConnect.parseTttSyncCallout('TTT_SYNC:{bad json'), null);
  assert.equal(DirectConnect.parseTttSyncCallout('TTT_SYNC:{"__proto__":{"polluted":true}}'), null);
  const compactSync = DirectConnect.buildTttSyncPayload({ pullTargetSec: 45, targetWkg: 4.1, scoringWheel: 4 });
  assert.ok(compactSync.length <= 60);
  assert.equal(DirectConnect.parseTttSyncCallout(compactSync).pull, 45);

  // 6. Callout rate limiting and duplicate suppression
  let pubState = DirectConnect.applySquadSnapshot(
    DirectConnect.createDirectConnectState(),
    { connected: true, roomCode: 'TTT-1111-2222', ownedByPlugin: true, members: [] },
    20_000
  );
  const ok1 = DirectConnect.canPublishCallout(pubState, 'ROTATE', 20_000);
  assert.equal(ok1.ok, true);
  pubState = DirectConnect.markCalloutPublished(pubState, ok1.cleanText, 20_000);
  assert.equal(DirectConnect.canPublishCallout(pubState, 'EASE', 20_500).ok, false);
  assert.equal(DirectConnect.canPublishCallout(pubState, 'ROTATE', 22_000).ok, false);
  assert.equal(DirectConnect.canPublishCallout(pubState, 'EASE', 22_000).ok, true);

  // 7. Permission denied & teardown reset
  const denied = DirectConnect.applySquadError(pubState, 'Permission denied for org.fshud.ttt-tactical-assistant: missing "squad:sync"');
  assert.equal(denied.permissionDenied, true);
  assert.equal(denied.connected, false);
  assert.equal(denied.members.length, 0);

  const tornDown = DirectConnect.resetForTeardown(pubState);
  assert.equal(tornDown.connected, false);
  assert.equal(tornDown.members.length, 0);
  assert.equal(tornDown.roomCode, null);
});
