// Tests for the multi-instance poll ownership rule (mods/llmon/pollsync.js):
// exactly one llmon instance may auto-poll the endpoints at a time — the
// details overlay while its heartbeat is fresh, otherwise the sidebar.
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  DETAIL_BEAT_KEY,
  BEAT_REFRESH_MS,
  BEAT_STALE_MS,
  isDetailPollActive,
  shouldAutoPoll,
} from "../mods/llmon/pollsync.js";

test("shared key and timing constants are sane", () => {
  assert.equal(DETAIL_BEAT_KEY, "llmon.detail.beat");
  assert.ok(BEAT_REFRESH_MS > 0 && BEAT_STALE_MS > BEAT_REFRESH_MS);
});

test("sidebar polls when no details heartbeat exists", () => {
  assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: 0 }), true);
  assert.equal(shouldAutoPoll({ isDetail: false }), true); // defaults
  assert.equal(isDetailPollActive(0), false);
  assert.equal(isDetailPollActive(null), false);
  assert.equal(isDetailPollActive(undefined), false);
});

test("sidebar yields while the details heartbeat is fresh", () => {
  const now = 1_000_000;
  assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: now - 1000, nowMs: now }), false);
  // exactly at the staleness boundary counts as stale (strict <)
  assert.equal(isDetailPollActive(now - BEAT_STALE_MS, now), false);
  assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: now - BEAT_STALE_MS + 1, nowMs: now }), false);
});

test("stale heartbeat self-heals: sidebar resumes polling", () => {
  const now = 1_000_000;
  assert.equal(isDetailPollActive(now - BEAT_STALE_MS - 1, now), false);
  assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: now - 600_000, nowMs: now }), true);
});

test("junk heartbeat values never wedge the sidebar out of polling", () => {
  const now = 1_000_000;
  for (const junk of ["abc", NaN, Infinity, -5, {}]) {
    assert.equal(isDetailPollActive(junk, now), false, `junk: ${String(junk)}`);
    assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: junk, nowMs: now }), true);
  }
});

test("string timestamps from the shared store are coerced", () => {
  const now = 1_000_000;
  // shared() may hand back numeric strings depending on the store backend
  assert.equal(isDetailPollActive(String(now - 2000), now), true);
  assert.equal(shouldAutoPoll({ isDetail: false, detailBeatAt: String(now - 2000), nowMs: now }), false);
});

test("the details instance always owns polling", () => {
  const now = 1_000_000;
  assert.equal(shouldAutoPoll({ isDetail: true, detailBeatAt: 0, nowMs: now }), true);
  assert.equal(shouldAutoPoll({ isDetail: true, detailBeatAt: now - 999_999, nowMs: now }), true);
});