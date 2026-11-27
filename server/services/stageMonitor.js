const http = require('http');

const BELLBEAST_STAGE_URL = process.env.BELLBEAST_STAGE_URL || 'http://localhost:443/api/stage';
const POLL_INTERVAL_MS = parseInt(process.env.STAGE_POLL_MS, 10) || 30_000;   // 30s = aquadat.ping cadence; env ใช้แค่ใน E2E
// Debounce: a new reading must repeat this many consecutive polls before it is
// committed. Shields every stage consumer from a flapping Aquadat.ping (1,0,1,0…)
// and from one-off BellBeast network blips. ~2 × 30s ≈ 60s to switch.
const STABLE_POLLS = 2;

// Committed state
let _stage = 1;         // last KNOWN numeric stage (kept for display when it later goes unknown)
let _known = false;     // true only when BellBeast's stage came from Aquadat.ping (not its "default" fallback / unreachable)
let _lastPoll = null;

// Debounce candidate (a reading that disagrees with committed, awaiting confirmation)
let _pendKnown = null;
let _pendStage = null;
let _pendCount = 0;

// Effective stage for ALL data paths (writes, queue flush, daily report, login).
// Unknown (Aquadat.ping down / BellBeast unreachable) → 0 (offline), so callers
// treat the plant as offline instead of falsely assuming AquaDAT is live.
function getStage() { return _known ? _stage : 0; }

function isStageKnown() { return _known; }

// Kept as an explicit alias for the login page + bypass buttons. Same value as
// getStage() now that getStage() also folds in _known.
function getLoginStage() { return _known ? _stage : 0; }

function _fetchStage() {
  return new Promise((resolve) => {
    const req = http.get(BELLBEAST_STAGE_URL, { timeout: 5000 }, (res) => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        try {
          const obj = JSON.parse(raw);
          if (typeof obj.stage !== 'number') return resolve(null);
          resolve({ stage: obj.stage, known: obj.source !== 'default' });
        } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// Does a reading already match what we have committed? (stage value is irrelevant while unknown)
function _matchesCommitted(known, stage) {
  if (known !== _known) return false;
  return known ? stage === _stage : true;
}

async function _poll() {
  _lastPoll = new Date().toISOString();
  const result = await _fetchStage();
  // Unreachable → treat as "unknown" reading; keep last numeric for display, known=false.
  const known = result === null ? false : !!result.known;
  const stage = result === null ? _stage : result.stage;

  // Reading agrees with committed state → clear any pending candidate.
  if (_matchesCommitted(known, stage)) { _pendKnown = null; _pendStage = null; _pendCount = 0; return; }

  // Reading disagrees → it must persist STABLE_POLLS times before we commit it.
  const sameAsPending = _pendCount > 0 && known === _pendKnown && (known ? stage === _pendStage : true);
  if (sameAsPending) {
    _pendCount++;
  } else {
    _pendKnown = known; _pendStage = stage; _pendCount = 1;
  }
  if (_pendCount < STABLE_POLLS) return;

  // Commit the debounced reading.
  const prevEff = getStage();
  _known = known;
  if (known) _stage = stage;   // only overwrite the numeric when it is actually known
  _pendKnown = null; _pendStage = null; _pendCount = 0;
  const newEff = getStage();
  if (newEff !== prevEff) {
    console.log(`[stageMonitor] stage ${prevEff} → ${newEff}${_known ? ' (Aquadat.ping)' : ' (unknown → offline)'}`);
  }
}

function start() {
  _poll(); // immediate first check
  setInterval(_poll, POLL_INTERVAL_MS);
}

module.exports = { getStage, isStageKnown, getLoginStage, start };
