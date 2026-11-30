import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveBillingAccess } from "../src/types/billing/subscription.ts";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const before = "2026-11-29T12:00:00Z";
const after = "2026-12-30T12:00:00Z";

function subscription(overrides = {}) {
  return {
    stripe_subscription_id: "sub_test",
    stripe_price_id: "price_test",
    status: "active",
    paid_through: after,
    current_period_end: after,
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: null,
    ended_at: null,
    updated_at: "2026-11-30T11:00:00Z",
    ...overrides,
  };
}

test("no subscription means Free", () => {
  assert.deepEqual(deriveBillingAccess([], NOW), {
    plan: "free",
    accessUntil: null,
    renewalCanceled: false,
    paymentPastDue: false,
  });
});

test("active without a paid invoice does not grant Pro", () => {
  assert.equal(deriveBillingAccess([subscription({ paid_through: null })], NOW).plan, "free");
});

test("confirmed active payment grants Pro only until paid-through", () => {
  const pro = deriveBillingAccess([subscription()], NOW);
  assert.equal(pro.plan, "pro");
  assert.equal(pro.accessUntil, after);
  assert.equal(deriveBillingAccess([subscription({ paid_through: before })], NOW).plan, "free");
});

test("scheduled cancellation retains prepaid Pro and flags renewal", () => {
  const plan = deriveBillingAccess([subscription({ cancel_at_period_end: true })], NOW);
  assert.equal(plan.plan, "pro");
  assert.equal(plan.renewalCanceled, true);
});

test("past due retains only already-paid access", () => {
  const result = deriveBillingAccess([subscription({ status: "past_due" })], NOW);
  assert.equal(result.plan, "pro");
  assert.equal(result.paymentPastDue, true);
  assert.equal(deriveBillingAccess([subscription({ status: "past_due", paid_through: before })], NOW).plan, "free");
});

test("terminal or paused subscriptions do not grant Pro", () => {
  for (const status of ["canceled", "unpaid", "paused", "incomplete", "trialing", "incomplete_expired"]) {
    assert.equal(deriveBillingAccess([subscription({ status })], NOW).plan, "free", status);
  }
  assert.equal(deriveBillingAccess([subscription({ ended_at: before })], NOW).plan, "free");
});

test("select most recent eligible paid-through date", () => {
  const result = deriveBillingAccess([
    subscription({ stripe_subscription_id: "sub_old", paid_through: "2026-12-05T00:00:00Z" }),
    subscription({ stripe_subscription_id: "sub_new", paid_through: after, cancel_at_period_end: true }),
  ], NOW);
  assert.equal(result.accessUntil, after);
  assert.equal(result.renewalCanceled, true);
});
