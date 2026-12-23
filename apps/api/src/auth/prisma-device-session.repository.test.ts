import assert from 'node:assert/strict';
import test from 'node:test';
import { PrismaDeviceSessionRepository } from './prisma-device-session.repository';

test('device limit transaction casts PostgreSQL advisory lock result to text and evicts stalest session', async () => {
  let lockQuery = '';
  let evictedIds: string[] = [];
  const transaction = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      lockQuery = strings.join('?');
      return [{ lock: '' }];
    },
    deviceSession: {
      findMany: async () => [{ id: 'old-1' }, { id: 'old-2' }],
      updateMany: async (args: { where: { id: { in: string[] } } }) => {
        evictedIds = args.where.id.in;
        return { count: evictedIds.length };
      },
      create: async () => undefined,
    },
  };
  const repository = new PrismaDeviceSessionRepository({
    $transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction),
  } as never);

  const created = await repository.createIfBelowLimit({
    id: 'session-3',
    userId: 'user-1',
    installationHash: 'installation-hash',
    deviceName: 'Test PC',
    refreshTokenHash: 'refresh-hash',
    createdAt: new Date(),
    lastSeenAt: new Date(),
    revokedAt: null,
  }, 2);

  assert.equal(created, true);
  assert.ok(lockQuery.includes('::text AS lock'));
  assert.deepEqual(evictedIds, ['old-1']);
});
