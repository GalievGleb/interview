import assert from 'node:assert/strict';
import test from 'node:test';
import { PromoService, applyDiscountRub } from './promo.service';

class MemoryRedis {
  kv = new Map<string, string>();
  sets = new Map<string, Set<string>>();

  getClient() {
    return {
      get: async (key: string) => this.kv.get(key) ?? null,
      set: async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && this.kv.has(key)) return null;
        this.kv.set(key, value);
        return 'OK';
      },
      sadd: async (key: string, member: string) => {
        const set = this.sets.get(key) ?? new Set<string>();
        set.add(member);
        this.sets.set(key, set);
        return 1;
      },
      smembers: async (key: string) => [...(this.sets.get(key) ?? new Set<string>())],
    };
  }
}

test('applyDiscountRub rounds 10% discount cleanly', () => {
  assert.equal(applyDiscountRub(1490, 10), 1341);
  assert.equal(applyDiscountRub(2990, 10), 2691);
  assert.equal(applyDiscountRub(14900, 10), 13410);
  assert.equal(applyDiscountRub(29900, 10), 26910);
});

test('promo lifecycle: create, validate, track visits/checkouts, idempotent paid count, toggle', async () => {
  const redis = new MemoryRedis();
  const service = new PromoService(redis as never);

  const created = await service.create({ code: 'ivan_qa', discountPercent: 10, note: 'Канал Ивана' });
  assert.equal(created.code, 'IVAN_QA');
  assert.equal(created.discountPercent, 10);
  assert.equal(created.active, true);

  const check = await service.validateForPlan('ivan_qa', 'max', 'monthly');
  assert.equal(check.valid, true);
  assert.equal(check.originalRub, 2990);
  assert.equal(check.finalRub, 2691);
  assert.equal(check.savedRub, 299);

  assert.equal(await service.recordVisit('IVAN_QA'), true);
  await service.recordCheckout('IVAN_QA');

  const firstPaid = await service.recordPaidPayment('IVAN_QA', {
    paymentId: 'pay-1',
    email: 'buyer@example.com',
    plan: 'max',
    period: 'monthly',
    amountRub: 2691,
    paidAt: '2026-12-15T12:00:00.000Z',
  });
  const duplicatePaid = await service.recordPaidPayment('IVAN_QA', {
    paymentId: 'pay-1',
    email: 'buyer@example.com',
    plan: 'max',
    period: 'monthly',
    amountRub: 2691,
    paidAt: '2026-12-15T12:00:01.000Z',
  });
  assert.equal(firstPaid, true);
  assert.equal(duplicatePaid, false);

  const stats = await service.get('IVAN_QA');
  assert.equal(stats?.visits, 1);
  assert.equal(stats?.checkouts, 1);
  assert.equal(stats?.paidCount, 1);
  assert.equal(stats?.revenueRub, 2691);
  assert.equal(stats?.recentPayments.length, 1);

  await service.setActive('IVAN_QA', false);
  const disabledCheck = await service.validateForPlan('IVAN_QA', 'max', 'monthly');
  assert.equal(disabledCheck.valid, false);
  assert.equal(disabledCheck.finalRub, 2990);
});
