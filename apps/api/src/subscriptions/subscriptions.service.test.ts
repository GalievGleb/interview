import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { verifyLicenseKey } from '../gateway/license.util';
import { SubscriptionsService } from './subscriptions.service';

function rawKeyPair(): { privateKeyHex: string; publicKeyHex: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKeyHex: pkcs8.subarray(-32).toString('hex'),
    publicKeyHex: spki.subarray(-32).toString('hex'),
  };
}

test('stores a paid entitlement by normalized email when the account does not exist yet', async () => {
  const created: unknown[] = [];
  const prisma = {
    user: { findUnique: async () => null },
    pendingEntitlement: {
      upsert: async (input: unknown) => { created.push(input); return input; },
    },
  };
  const service = new SubscriptionsService(prisma as never);

  const result = await service.activateForEmail(
    ' Buyer@Example.COM ', 'BASIC' as never, 'YOOKASSA', 'payment-1', 30,
  );

  assert.deepEqual(result, { pending: true });
  assert.deepEqual(created, [{
    where: { provider_externalId: { provider: 'YOOKASSA', externalId: 'payment-1' } },
    create: {
      email: 'buyer@example.com', plan: 'BASIC', provider: 'YOOKASSA',
      externalId: 'payment-1', durationDays: 30,
    },
    update: {},
  }]);
});

test('claiming pending purchases activates each payment once for the verified account', async () => {
  const activated: string[] = [];
  const claimed: string[] = [];
  const pending = [
    { id: 'pending-1', plan: 'BASIC', provider: 'YOOKASSA', externalId: 'payment-1', durationDays: 30 },
    { id: 'pending-2', plan: 'BASIC', provider: 'YOOKASSA', externalId: 'payment-2', durationDays: 30 },
  ];
  const prisma = {
    pendingEntitlement: {
      findMany: async () => pending,
      updateMany: async ({ where }: { where: { id: string } }) => { claimed.push(where.id); },
    },
  };
  const service = new SubscriptionsService(prisma as never);
  service.activateSubscription = async (_userId, _plan, _provider, externalId) => {
    activated.push(externalId);
    return {} as never;
  };

  await service.claimPending('user-1', 'BUYER@example.com');

  assert.deepEqual(activated, ['payment-1', 'payment-2']);
  assert.deepEqual(claimed, ['pending-1', 'pending-2']);
});

test('transactional entitlement locks cast PostgreSQL void results to text', async () => {
  const queries: string[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return [{ lock: '' }];
    },
    pendingEntitlement: { findMany: async () => [] },
  };
  const prisma = {
    $transaction: async (callback: (client: typeof tx) => Promise<void>) => callback(tx),
  };
  const service = new SubscriptionsService(prisma as never);

  await service.claimPending('user-1', 'buyer@example.com');

  assert.equal(queries.length, 2);
  assert.ok(queries.every((query) => query.includes('::text AS lock')));
});

test('subscription activation lock casts PostgreSQL void result to text', async () => {
  let lockQuery = '';
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      lockQuery = strings.join('?');
      return [{ lock: '' }];
    },
    subscription: {
      findUnique: async () => null,
      upsert: async (input: unknown) => input,
    },
  };
  const prisma = {
    $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
  };
  const service = new SubscriptionsService(prisma as never);

  await service.activateSubscription(
    'user-1', 'BASIC' as never, 'YOOKASSA', 'payment-1', new Date('2026-10-13T00:00:00Z'),
  );

  assert.ok(lockQuery.includes('::text AS lock'));
});

test('issues a 24-hour managed license for an active account subscription', async () => {
  const keys = rawKeyPair();
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const currentPeriodEnd = new Date(now.getTime() + 30 * 86_400_000);
  const prisma = {
    user: {
      findUnique: async () => ({
        id: 'user-1',
        email: 'buyer@example.com',
        subscription: { plan: 'PRO', status: 'ACTIVE', currentPeriodEnd },
      }),
    },
  };
  const service = new SubscriptionsService(prisma as never, {
    privateKeyHex: keys.privateKeyHex,
    now: () => now,
  });

  const result = await service.getManagedLicense('user-1');
  const verified = result.active && result.key
    ? verifyLicenseKey(result.key, keys.publicKeyHex)
    : null;

  assert.equal(result.active, true);
  assert.equal(verified?.payload.email, 'buyer@example.com');
  assert.equal(verified?.payload.plan, 'max');
  assert.equal(verified?.payload.source, 'account');
  assert.equal(verified?.payload.account_id, 'user-1');
  assert.equal(verified?.payload.tokens_month, 20_000_000);
  assert.equal(new Date(result.expiresAt!).getTime() - now.getTime(), 86_400_000);
});

test('signs the advertised Basic monthly budget into the managed entitlement', async () => {
  const keys = rawKeyPair();
  const now = new Date();
  const prisma = { user: { findUnique: async () => ({
    id: 'user-basic', email: 'basic@example.com',
    subscription: { plan: 'BASIC', status: 'ACTIVE', currentPeriodEnd: new Date(now.getTime() + 86400000) },
  }) } };
  const service = new SubscriptionsService(prisma as never, { privateKeyHex: keys.privateKeyHex, now: () => now });
  const result = await service.getManagedLicense('user-basic');
  assert.equal(verifyLicenseKey(result.key!, keys.publicKeyHex)?.budget, 5_000_000);
});

test('does not issue a managed license for an expired subscription', async () => {
  const prisma = {
    user: {
      findUnique: async () => ({
        id: 'user-1',
        email: 'buyer@example.com',
        subscription: {
          plan: 'PRO', status: 'ACTIVE', currentPeriodEnd: new Date('2026-09-12T12:00:00.000Z'),
        },
      }),
    },
  };
  const service = new SubscriptionsService(prisma as never, {
    privateKeyHex: '',
    now: () => new Date('2026-09-13T12:00:00.000Z'),
  });

  assert.deepEqual(await service.getManagedLicense('user-1'), {
    active: false, key: null, expiresAt: null,
  });
});

test('verified accounts receive a bounded trial shared across renewals', async () => {
  const keys = rawKeyPair();
  let now = new Date();
  const verifiedAt = new Date(now);
  const user = { id: 'trial-account', email: 'trial@example.com', emailVerifiedAt: verifiedAt, subscription: null };
  const service = new SubscriptionsService({ user: { findUnique: async () => user }, issuedLicense: {findMany:async()=>[]} } as never, {
    privateKeyHex: keys.privateKeyHex, now: () => now,
  });
  const first = await service.getManagedLicense(user.id);
  now = new Date(now.getTime() + 86_400_000);
  const second = await service.getManagedLicense(user.id);
  const one = verifyLicenseKey(first.key!, keys.publicKeyHex)!;
  const two = verifyLicenseKey(second.key!, keys.publicKeyHex)!;
  assert.equal(one.payload.plan, 'trial');
  assert.equal(one.budget, 300_000);
  assert.equal(one.id, two.id);
  now = new Date(verifiedAt.getTime() + 15 * 86_400_000);
  assert.equal((await service.getManagedLicense(user.id)).active, false);
});

test('an unverified account cannot obtain a free license', async () => {
  const service = new SubscriptionsService({ user: { findUnique: async () => ({
    id: 'unverified', email: 'trial@example.com', emailVerifiedAt: null, subscription: null,
  }) } } as never, { privateKeyHex: '', now: () => new Date() });
  assert.equal((await service.getManagedLicense('unverified')).active, false);
});

test('reports a stale active database row as expired after its paid period ends', async () => {
  const prisma = {
    user: {
      findUnique: async () => ({
        subscription: {
        plan: 'PRO', status: 'ACTIVE', currentPeriodEnd: new Date('2026-09-12T12:00:00.000Z'),
        sttMinutesUsed: 12, llmTokensUsed: 34,
        },
      }),
    },
  };
  const service = new SubscriptionsService(prisma as never, {
    privateKeyHex: '',
    now: () => new Date('2026-09-13T12:00:00.000Z'),
  });

  const result = await service.getSubscriptionInfo('user-1');

  assert.equal(result.status, 'EXPIRED');
});

test('verified recipient gets registered Max and managed license while other emails do not', async () => {
  const keys=rawKeyPair();
  const now=new Date();
  const end=new Date(now.getTime()+7*86400000);
  const rows=new Map();
  const user={id:'u',email:'buyer@example.com',emailVerifiedAt:now,subscription:null as any};
  const prisma={user:{findUnique:async()=>user},issuedLicense:{
    upsert:async({where,create}:any)=>{if(!rows.has(where.id))rows.set(where.id,create);},
    findMany:async({where}:any)=>[...rows.values()].filter(g=>g.email===where.email),
  },subscription:{upsert:async({create}:any)=>user.subscription={...create,llmTokensUsed:45,sttMinutesUsed:2}}};
  const service=new SubscriptionsService(prisma as never,{privateKeyHex:keys.privateKeyHex,now:()=>now});
  const {mintLicenseKey}=await import('../gateway/license.util');
  const key=mintLicenseKey({email:user.email,plan:'max',expiresAt:Math.floor(end.getTime()/1000)},keys.privateKeyHex);
  const previous=process.env.LICENSE_PUBLIC_KEY_HEX;
  process.env.LICENSE_PUBLIC_KEY_HEX=keys.publicKeyHex;
  try {
    await service.registerIssuedLicense(key);
    await service.registerIssuedLicense(key);
    assert.equal(rows.size,1);
    assert.equal((await service.getSubscriptionInfo('u')).plan,'PRO');
    assert.equal((await service.getSubscriptionInfo('u')).llmTokensUsed,45);
    assert.equal(verifyLicenseKey((await service.getManagedLicense('u')).key!,keys.publicKeyHex)?.payload.plan,'max');
    user.email='other@example.com'; user.subscription=null;
    assert.equal((await service.getSubscriptionInfo('u')).plan,null);
    user.email='buyer@example.com'; user.emailVerifiedAt=null as any;
    assert.equal((await service.getSubscriptionInfo('u')).plan,null);
  } finally {if(previous===undefined)delete process.env.LICENSE_PUBLIC_KEY_HEX;else process.env.LICENSE_PUBLIC_KEY_HEX=previous;}
});
