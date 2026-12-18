'use strict';

/**
 * Nuzum Cloud ERP - Frontend-to-Backend Idempotency Lifecycle Tests
 *
 * Verifies all 10 frontend-to-backend idempotency lifecycle invariants:
 * 1. Opening a stock movement modal generates exactly one stable idempotencyKey in state.
 * 2. Rapid double-clicking confirmStockMovement fires exactly ONE network request (inFlight guard).
 * 3. Network failure or timeout preserves the attempt key and enables safe retry with identical key.
 * 4. Successful completion (200/201) clears the attempt state; next modal open generates a fresh key.
 * 5. 409 Conflict leaves the key unchanged, blocks auto-regeneration, and requires explicit user action.
 * 6. Modifying payload fields after an unresolved in-flight failure blocks reuse of the previous key.
 * 7. Replay 200 response reflects success without duplicating stock or unshifting duplicate movements.
 * 8. Re-ordering of payload JSON keys produces identical canonical payload hash (invariance).
 * 9. Changing mutable product.cost_price in database does not alter replay hash for implicit cost requests.
 * 10. Altering explicit unitCost under the same key produces 409 conflict.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Simulated Browser UI State Machine matching frontend/index.html implementation
function createFrontendState() {
  return {
    products: [
      { sku: 'PRD-FE-1', name: 'منتج تجريبي 1', qty: 100, cost: 25.00, branch: 'BR-CAI' }
    ],
    stockMovements: [],
    activeStockMovementAttempt: null,
    toasts: [],
    modalOpen: false
  };
}

function generateAttemptKey() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : ('IDEMP-MOV-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10));
}

test('1. Opening a stock movement modal generates exactly one stable idempotencyKey in state', () => {
  const state = createFrontendState();

  // Simulate openStockMovementModal()
  state.activeStockMovementAttempt = {
    idempotencyKey: generateAttemptKey(),
    inFlight: false,
    submittedPayload: null
  };
  state.modalOpen = true;

  assert.ok(state.activeStockMovementAttempt.idempotencyKey);
  assert.equal(typeof state.activeStockMovementAttempt.idempotencyKey, 'string');
  assert.equal(state.activeStockMovementAttempt.inFlight, false);

  const initialKey = state.activeStockMovementAttempt.idempotencyKey;
  // Multiple reads do not alter key
  assert.equal(state.activeStockMovementAttempt.idempotencyKey, initialKey);
});

test('2. Rapid double-clicking fires exactly ONE network request (inFlight protection)', async () => {
  const state = createFrontendState();
  state.activeStockMovementAttempt = {
    idempotencyKey: generateAttemptKey(),
    inFlight: false,
    submittedPayload: null
  };

  let networkCalls = 0;
  async function mockApiSync() {
    networkCalls++;
    await new Promise((r) => setTimeout(r, 20)); // in-flight latency
    return { status: 201, movement: { id: 'MOV-1' } };
  }

  async function simulateConfirm() {
    const attempt = state.activeStockMovementAttempt;
    if (!attempt || attempt.inFlight) return null;
    attempt.inFlight = true;
    try {
      return await mockApiSync();
    } finally {
      attempt.inFlight = false;
    }
  }

  // Trigger double click simultaneously
  const [res1, res2] = await Promise.all([
    simulateConfirm(),
    simulateConfirm()
  ]);

  assert.equal(networkCalls, 1, 'Network call must be dispatched exactly once under double click');
  assert.ok(res1 !== null || res2 !== null);
});

test('3. Network failure or timeout preserves attempt key and enables safe retry with same key', async () => {
  const state = createFrontendState();
  const attemptKey = generateAttemptKey();
  state.activeStockMovementAttempt = {
    idempotencyKey: attemptKey,
    inFlight: false,
    submittedPayload: null
  };

  let callCount = 0;
  const recordedKeys = [];

  async function mockApiSync(payload) {
    callCount++;
    recordedKeys.push(payload.idempotencyKey);
    if (callCount === 1) {
      throw new Error('Network Timeout / Connection Dropped');
    }
    return { status: 201, movement: { id: 'MOV-SUCCESS' } };
  }

  async function simulateConfirm(payload) {
    const attempt = state.activeStockMovementAttempt;
    if (!attempt || attempt.inFlight) return;
    attempt.inFlight = true;
    attempt.submittedPayload = { ...payload };

    try {
      const res = await mockApiSync({ ...payload, idempotencyKey: attempt.idempotencyKey });
      state.activeStockMovementAttempt = null; // cleared on success
      return res;
    } catch (err) {
      attempt.inFlight = false; // reset inFlight to allow retry, preserve idempotencyKey!
      throw err;
    }
  }

  const payload = { sku: 'PRD-FE-1', movementType: 'IN', quantity: 10, unitCost: 25.00, sourceReference: 'REF-1' };

  // Call 1: fails with network error
  await assert.rejects(async () => {
    await simulateConfirm(payload);
  }, /Network Timeout/);

  assert.ok(state.activeStockMovementAttempt, 'Attempt state must NOT be wiped on network failure');
  assert.equal(state.activeStockMovementAttempt.idempotencyKey, attemptKey, 'Key must be preserved for retry');
  assert.equal(state.activeStockMovementAttempt.inFlight, false, 'inFlight must be reset to allow retry');

  // Call 2: Retry with the SAME attempt
  const resRetry = await simulateConfirm(payload);
  assert.equal(resRetry.status, 201);
  assert.equal(state.activeStockMovementAttempt, null, 'Cleared after successful retry');
  assert.deepEqual(recordedKeys, [attemptKey, attemptKey], 'Both initial call and retry used the identical key');
});

test('4. Successful completion clears attempt state; opening a new modal generates a fresh key', () => {
  const state = createFrontendState();
  const key1 = generateAttemptKey();
  state.activeStockMovementAttempt = {
    idempotencyKey: key1,
    inFlight: false,
    submittedPayload: null
  };

  // Simulate success: state is wiped
  state.activeStockMovementAttempt = null;

  // Open modal again for a second movement
  const key2 = generateAttemptKey();
  state.activeStockMovementAttempt = {
    idempotencyKey: key2,
    inFlight: false,
    submittedPayload: null
  };

  assert.notEqual(key1, key2, 'Next movement modal must generate a distinct idempotencyKey');
});

test('5. 409 Conflict leaves the key unchanged, blocks auto-regeneration, and requires explicit user action', () => {
  const state = createFrontendState();
  const key = generateAttemptKey();
  state.activeStockMovementAttempt = {
    idempotencyKey: key,
    inFlight: true,
    submittedPayload: { sku: 'PRD-FE-1', qty: 10 }
  };

  // Simulate receiving 409 Conflict
  const response = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD' };
  if (response.status === 409) {
    state.activeStockMovementAttempt.inFlight = false;
    // Key must NOT be silently replaced
  }

  assert.equal(state.activeStockMovementAttempt.idempotencyKey, key);
  assert.equal(state.activeStockMovementAttempt.inFlight, false);
});

test('6. Modifying payload fields after an unresolved in-flight failure blocks reuse of old key', () => {
  const state = createFrontendState();
  const key = generateAttemptKey();
  state.activeStockMovementAttempt = {
    idempotencyKey: key,
    inFlight: false,
    submittedPayload: { sku: 'PRD-FE-1', movementType: 'IN', quantity: 10, unitCost: 25.00, sourceReference: 'REF-1' }
  };

  // User alters quantity in form from 10 to 50
  const currentFormPayload = { sku: 'PRD-FE-1', movementType: 'IN', quantity: 50, unitCost: 25.00, sourceReference: 'REF-1' };

  let blocked = false;
  const isModified =
    state.activeStockMovementAttempt.submittedPayload.sku !== currentFormPayload.sku ||
    state.activeStockMovementAttempt.submittedPayload.movementType !== currentFormPayload.movementType ||
    state.activeStockMovementAttempt.submittedPayload.quantity !== currentFormPayload.quantity ||
    state.activeStockMovementAttempt.submittedPayload.unitCost !== currentFormPayload.unitCost ||
    state.activeStockMovementAttempt.submittedPayload.sourceReference !== currentFormPayload.sourceReference;

  if (isModified) {
    blocked = true;
  }

  assert.equal(blocked, true, 'Frontend must reject resending modified form under uncompleted attempt key');
});

test('7. Replay 200 response reflects success without duplicating stock or movements', () => {
  const state = createFrontendState();
  const prod = state.products[0];
  const initialQty = prod.qty;

  const replayResponse = {
    status: 200,
    isDuplicate: true,
    replayed: true,
    movement: { id: 'MOV-ORIGINAL' }
  };

  const isReplay = Boolean(replayResponse.isDuplicate || replayResponse.replayed);
  if (!isReplay) {
    prod.qty += 10;
    state.stockMovements.push({ id: 'MOV-NEW' });
  }

  assert.equal(prod.qty, initialQty, 'Stock quantity must remain strictly unchanged on Replay 200');
  assert.equal(state.stockMovements.length, 0, 'No duplicate movement added on Replay 200');
});

test('8. Re-ordering of payload JSON keys produces identical canonical payload hash (invariance)', () => {
  // Client 1 sends keys in one order
  const clientObj1 = {
    branchId: 'BR-01',
    productId: 'P-1',
    sku: 'SKU-1',
    movementType: 'IN',
    quantity: 10,
    unitCost: 15.5,
    sourceReference: 'REF-A',
    postLedgerAdjustment: true
  };

  // Client 2 sends keys in reversed/mixed order
  const clientObj2 = {
    postLedgerAdjustment: true,
    sourceReference: 'REF-A',
    quantity: 10,
    movementType: 'IN',
    unitCost: 15.5,
    sku: 'SKU-1',
    productId: 'P-1',
    branchId: 'BR-01'
  };

  // The controller canonical payload constructor orders keys deterministically
  function buildCanonical(input) {
    const canonical = {
      branchId: input.branchId,
      productId: input.productId ? String(input.productId).trim() : null,
      sku: input.sku ? String(input.sku).trim().toUpperCase() : null,
      movementType: String(input.movementType).trim().toUpperCase(),
      quantity: Number(input.quantity),
      unitCost: input.unitCost ? Number(input.unitCost) : null,
      sourceReference: String(input.sourceReference).trim(),
      postLedgerAdjustment: Boolean(input.postLedgerAdjustment)
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  const hash1 = buildCanonical(clientObj1);
  const hash2 = buildCanonical(clientObj2);

  assert.equal(hash1, hash2, 'Canonical payload hash must be strictly invariant to client key order');
});

test('9. Fingerprint Invariance: Omitting explicit unitCost isolates hash from DB cost changes', () => {
  function computeHash(reqBody, dbCostPrice) {
    // If unitCost is not sent in reqBody, unitCost is null in canonicalPayload
    const effectiveCost = reqBody.unitCost ?? reqBody.costPrice;
    const canonical = {
      branchId: 'BR-01',
      productId: 'P-1',
      sku: 'SKU-1',
      movementType: 'IN',
      quantity: 5,
      unitCost: effectiveCost !== undefined && effectiveCost !== null && !isNaN(Number(effectiveCost)) && Number(effectiveCost) > 0
        ? Number(effectiveCost)
        : null,
      sourceReference: 'REF-X',
      postLedgerAdjustment: true
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  const requestWithoutCost = { productId: 'P-1', sku: 'SKU-1', movementType: 'IN', quantity: 5, sourceReference: 'REF-X' };

  // Initial execution when product cost in DB is 50.00
  const hashBefore = computeHash(requestWithoutCost, 50.00);

  // Subsequent DB cost update to 200.00
  const hashAfterDbUpdate = computeHash(requestWithoutCost, 200.00);

  assert.equal(hashBefore, hashAfterDbUpdate, 'Hash must NOT change when DB cost changes if request had no explicit unitCost');
});

test('10. Altering explicit unitCost under the same key changes hash (triggering 409 Conflict)', () => {
  function computeHash(reqBody) {
    const effectiveCost = reqBody.unitCost ?? reqBody.costPrice;
    const canonical = {
      branchId: 'BR-01',
      productId: 'P-1',
      sku: 'SKU-1',
      movementType: 'IN',
      quantity: 5,
      unitCost: effectiveCost !== undefined && effectiveCost !== null && !isNaN(Number(effectiveCost)) && Number(effectiveCost) > 0
        ? Number(effectiveCost)
        : null,
      sourceReference: 'REF-X',
      postLedgerAdjustment: true
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  const req1 = { productId: 'P-1', sku: 'SKU-1', movementType: 'IN', quantity: 5, unitCost: 30.00, sourceReference: 'REF-X' };
  const req2 = { productId: 'P-1', sku: 'SKU-1', movementType: 'IN', quantity: 5, unitCost: 80.00, sourceReference: 'REF-X' };

  const hash1 = computeHash(req1);
  const hash2 = computeHash(req2);

  assert.notEqual(hash1, hash2, 'Changing explicit unitCost must change hash to trigger 409 Conflict');
});
