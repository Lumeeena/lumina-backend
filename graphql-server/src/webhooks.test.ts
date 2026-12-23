import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  decryptWebhookSecret,
  deleteWebhook,
  dispatchWebhookEvent,
  encryptWebhookSecret,
  isPrivateOrLoopbackIp,
  listWebhookDeliveries,
  listWebhooks,
  processDueWebhookDeliveries,
  registerWebhook,
  signPayload,
  validateWebhookUrl,
  rotateWebhookSecret,
  sendTestWebhook,
  updateWebhook,
  validateWebhookFilter,
  WEBHOOK_EVENT_TYPES,
  WebhookValidationError,
} from './webhooks';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

interface StoredDelivery {
  id: number;
  webhook_id: string;
  api_key_id: number;
  event_type: string;
  payload: unknown;
  attempt: number;
  status: 'pending' | 'delivered' | 'failed' | 'dead_lettered';
  http_status: number | null;
  error: string | null;
  delivered_at: Date;
  next_attempt_at: Date | null;
}

interface StoredRegistration {
  id: string;
  api_key_id: number;
  network: string;
  url: string;
  secret_ciphertext: string;
  filter: { eventTypes?: string[] };
  active: boolean;
  failure_count: number;
  last_delivery_at: Date | null;
  created_at: Date;
}

interface FakeClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
  release: () => void;
  locks: Set<number>;
}

/** In-memory stand-in for the two webhook tables, including row locks. */
class FakeWebhookStore {
  now = 1_700_000_000_000;
  registrations: StoredRegistration[] = [];
  deliveries: StoredDelivery[] = [];
  locked = new Set<number>();
  sqls: string[] = [];
  private nextId = 1;

  constructor(registration?: Partial<StoredRegistration>) {
    this.registrations.push({
      id: '00000000-0000-0000-0000-000000000001',
      api_key_id: 42,
      network: 'mainnet',
      url: 'https://hooks.example.com/retry',
      secret_ciphertext: encryptWebhookSecret('whsec_test', 'enc-key'),
      filter: { eventTypes: ['ledger'] },
      active: true,
      failure_count: 0,
      last_delivery_at: null,
      created_at: new Date(this.now),
      ...registration,
    });
  }

  pool(): Pool {
    const client: FakeClient = {
      locks: new Set<number>(),
      query: async (sql: string, params: unknown[] = []) => this.query(sql, params, client),
      release: () => this.releaseLocks(client),
    };
    return {
      query: async (sql: string, params: unknown[] = []) => this.query(sql, params),
      connect: async () => client,
    } as unknown as Pool;
  }

  private releaseLocks(client?: FakeClient): void {
    if (!client) return;
    for (const id of client.locks) this.locked.delete(id);
    client.locks.clear();
  }

  private query(
    sql: string,
    params: unknown[],
    client?: FakeClient
  ): { rows: any[]; rowCount: number } {
    const norm = sql.replace(/\s+/g, ' ').trim();
    this.sqls.push(norm);

    if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
      this.releaseLocks(client);
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM webhook_deliveries d') && norm.includes('FOR UPDATE OF d SKIP LOCKED')) {
      const due = this.deliveries.find(
        (d) =>
          d.status === 'pending' &&
          d.next_attempt_at !== null &&
          d.next_attempt_at.getTime() <= this.now &&
          !this.locked.has(d.id)
      );
      if (!due) return { rows: [], rowCount: 0 };
      this.locked.add(due.id);
      client?.locks.add(due.id);
      const reg = this.registrations.find((r) => r.id === due.webhook_id)!;
      return {
        rows: [{
          id: due.id,
          webhook_id: due.webhook_id,
          api_key_id: due.api_key_id,
          event_type: due.event_type,
          payload: due.payload,
          attempt: due.attempt,
          url: reg.url,
          secret_ciphertext: reg.secret_ciphertext,
          failure_count: reg.failure_count,
        }],
        rowCount: 1,
      };
    }

    if (norm.includes('FROM webhook_registrations') && !norm.includes('webhook_deliveries')) {
      const rows = this.registrations.filter((r) => {
        if (!r.active) return false;
        if (typeof params[0] === 'string' && norm.includes('network = $1')) {
          return r.network === params[0];
        }
        return true;
      });
      return { rows, rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO webhook_deliveries')) {
      const deadLetter = norm.includes("'dead_lettered'");
      const row: StoredDelivery = {
        id: this.nextId++,
        webhook_id: String(params[0]),
        api_key_id: Number(params[1]),
        event_type: String(params[2]),
        payload: JSON.parse(String(params[3])),
        attempt: Number(params[4]),
        status: deadLetter ? 'dead_lettered' : 'pending',
        http_status: deadLetter ? (params[5] as number | null) : null,
        error: deadLetter ? (params[6] as string | null) : null,
        delivered_at: new Date(this.now),
        next_attempt_at: deadLetter
          ? null
          : new Date(this.now + Number(params[5] ?? 0)),
      };
      this.deliveries.push(row);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE webhook_deliveries')) {
      const row = this.deliveries.find((d) => d.id === Number(params[0]));
      if (row) {
        if (norm.includes("status = 'delivered'")) {
          row.status = 'delivered';
          row.http_status = params[1] as number;
          row.error = null;
          row.next_attempt_at = null;
        } else if (norm.includes("status = 'failed'")) {
          row.status = 'failed';
          row.http_status = params[1] as number | null;
          row.error = params[2] as string | null;
          row.next_attempt_at = null;
        } else if (norm.includes("status = 'dead_lettered'")) {
          row.status = 'dead_lettered';
          row.http_status = null;
          row.error = params[1] as string;
          row.next_attempt_at = null;
        }
        row.delivered_at = new Date(this.now);
      }
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE webhook_registrations')) {
      const reg = this.registrations.find((r) => r.id === params[0]);
      if (reg) {
        if (norm.includes('last_delivery_at = NOW(), failure_count = 0')) {
          reg.last_delivery_at = new Date(this.now);
          reg.failure_count = 0;
        } else if (norm.includes('failure_count = $2')) {
          reg.failure_count = Number(params[1]);
          if (params[2] === true) reg.active = false;
        } else if (norm.includes('active = FALSE, failure_count = failure_count + 1')) {
          reg.active = false;
          reg.failure_count += 1;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM webhook_deliveries')) {
      const rows = this.deliveries
        .filter((d) => d.api_key_id === params[0])
        .sort((a, b) => b.delivered_at.getTime() - a.delivered_at.getTime() || b.id - a.id);
      return { rows: rows.slice(0, Number(params[params.length - 1] ?? 50)), rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  }
}

test('signPayload produces deterministic HMAC-SHA256 hex digest', () => {
  const sig1 = signPayload('super-secret', '{"type":"ledger"}');
  const sig2 = signPayload('super-secret', '{"type":"ledger"}');
  const sig3 = signPayload('other-secret', '{"type":"ledger"}');
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sig3);
  assert.match(sig1, /^[0-9a-f]{64}$/);
});

test('encryptWebhookSecret and decryptWebhookSecret round-trip with AES-256-GCM', () => {
  const enc = encryptWebhookSecret('my-signing-secret', 'prod-master-key-material');
  assert.ok(enc.startsWith('enc:v1:'));
  assert.ok(!enc.includes('my-signing-secret'));
  assert.equal(decryptWebhookSecret(enc, 'prod-master-key-material'), 'my-signing-secret');
});

test('validateWebhookUrl rejects loopback, private RFC1918, metadata, and internal hosts', async () => {
  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('10.0.0.5'), true);
  assert.equal(isPrivateOrLoopbackIp('172.16.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('192.168.1.10'), true);
  assert.equal(isPrivateOrLoopbackIp('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackIp('::1'), true);
  assert.equal(isPrivateOrLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('93.184.216.34'), false);

  for (const bad of [
    'http://127.0.0.1:8080/hook',
    'http://localhost/hook',
    'http://metadata.internal/latest',
    'https://10.20.30.40/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/hook',
    'file:///etc/passwd',
    'https://user:pass@example.com/hook',
  ]) {
    await assert.rejects(() => validateWebhookUrl(bad, PUBLIC_DNS), WebhookValidationError);
  }

  // Rejects domain resolving to a private IP (DNS SSRF protection).
  await assert.rejects(
    () =>
      validateWebhookUrl('https://evil.example/hook', async () => [
        { address: '192.168.0.1', family: 4 },
      ]),
    WebhookValidationError
  );

  // Accepts a public HTTPS URL.
  const ok = await validateWebhookUrl('https://hooks.example.com/stellar', PUBLIC_DNS);
  assert.equal(ok, 'https://hooks.example.com/stellar');
});

test('registerWebhook persists to DB, scopes by api_key_id, and survives restart', async () => {
  const stored: Array<Record<string, unknown>> = [];
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO webhook_registrations')) {
        const row = {
          id: params[0],
          api_key_id: params[1],
          network: params[2],
          url: params[3],
          secret_ciphertext: params[4],
          filter: JSON.parse(String(params[5])),
          active: true,
          failure_count: 0,
          last_delivery_at: null,
          created_at: new Date(),
        };
        stored.push(row);
        return { rows: [row], rowCount: 1 };
      }
      // DELETE must be matched before the SELECT branch: its SQL also contains
      // "FROM webhook_registrations", and the SELECT branch always reports a row.
      if (sql.includes('DELETE FROM webhook_registrations')) {
        const before = stored.length;
        const idx = stored.findIndex((r) => r['id'] === params[0] && r['api_key_id'] === params[1]);
        if (idx >= 0) stored.splice(idx, 1);
        return { rows: [], rowCount: before - stored.length };
      }
      if (sql.includes('FROM webhook_registrations')) {
        const rows = stored.filter((r) => r['api_key_id'] === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  const created = await registerWebhook(
    fakePool,
    { apiKeyId: 7, url: 'https://hooks.example.com/events', filter: { eventTypes: ['ledger'] } },
    { lookup: PUBLIC_DNS, encryptionKey: 'test-key' }
  );
  assert.equal(created.apiKeyId, 7);
  assert.ok(created.secret.length >= 32);

  // Key 7 sees it; key 8 does not.
  assert.equal((await listWebhooks(fakePool, 7)).length, 1);
  assert.equal((await listWebhooks(fakePool, 8)).length, 0);

  // Key 8 cannot delete key 7's webhook; key 7 can.
  assert.equal(await deleteWebhook(fakePool, 8, created.id), false);
  assert.equal(await deleteWebhook(fakePool, 7, created.id), true);
  assert.equal((await listWebhooks(fakePool, 7)).length, 0);
});

test('dispatchWebhookEvent persists a pending delivery that a fresh worker delivers after restart', async () => {
  const store = new FakeWebhookStore();
  const event = {
    type: 'ledger',
    network: 'mainnet',
    data: { ledger: 500 },
    timestamp: new Date('2026-05-01T00:00:00Z'),
  };

  await dispatchWebhookEvent(store.pool(), event);

  assert.equal(store.deliveries.length, 1);
  const queued = store.deliveries[0]!;
  assert.equal(queued.status, 'pending');
  assert.equal(queued.attempt, 0);
  assert.equal(queued.next_attempt_at?.getTime(), store.now);

  // A new worker/pool has no in-memory retry state to inherit: the row is the queue.
  store.now += 5_000;
  const seenSignatures: string[] = [];
  const processed = await processDueWebhookDeliveries(store.pool(), {
    lookup: PUBLIC_DNS,
    encryptionKey: 'enc-key',
    fetchFn: (async (_url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      const sig = init?.headers?.['X-Webhook-Signature'] ?? '';
      seenSignatures.push(sig);
      assert.equal(sig, signPayload('whsec_test', String(init?.body ?? '')));
      return { ok: true, status: 204 } as Response;
    }) as typeof fetch,
  });

  assert.equal(processed, 1);
  assert.equal(seenSignatures.length, 1);
  assert.equal(store.deliveries[0]!.status, 'delivered');
  assert.equal(store.deliveries[0]!.http_status, 204);
  assert.equal(store.deliveries[0]!.next_attempt_at, null);
  assert.equal(store.registrations[0]!.last_delivery_at?.getTime(), store.now);
});

test('failed attempts persist next_attempt_at, back off exponentially, and dead-letter', async () => {
  const store = new FakeWebhookStore({ failure_count: 2 });
  await dispatchWebhookEvent(store.pool(), {
    type: 'ledger',
    network: 'mainnet',
    data: { ledger: 500 },
    timestamp: new Date('2026-05-01T00:00:00Z'),
  });

  const seenSignatures: string[] = [];
  const deps = {
    lookup: PUBLIC_DNS,
    encryptionKey: 'enc-key',
    maxRetries: 2,
    retryBaseMs: 10,
    fetchFn: (async (_url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      const sig = init?.headers?.['X-Webhook-Signature'] ?? '';
      seenSignatures.push(sig);
      assert.equal(sig, signPayload('whsec_test', String(init?.body ?? '')));
      return { ok: false, status: 503 } as Response;
    }) as typeof fetch,
  };

  // Attempt 0 fails and schedules attempt 1 in 10ms.
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 1);
  assert.equal(store.deliveries[0]!.status, 'failed');
  assert.equal(store.deliveries[1]!.status, 'pending');
  assert.equal(store.deliveries[1]!.next_attempt_at!.getTime() - store.now, 10);

  // Not due yet: a poll before the scheduled time does nothing.
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 0);
  store.now += 9;
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 0);
  store.now += 1;

  // Attempt 1 fails and schedules attempt 2 in 20ms.
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 1);
  assert.equal(store.deliveries[1]!.status, 'failed');
  assert.equal(store.deliveries[2]!.attempt, 2);
  assert.equal(store.deliveries[2]!.next_attempt_at!.getTime() - store.now, 20);

  store.now += 20;
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 1);
  assert.equal(seenSignatures.length, 3);
  assert.deepEqual(store.deliveries.map((d) => d.status), [
    'failed',
    'failed',
    'failed',
    'dead_lettered',
  ]);
  assert.equal(store.deliveries[3]!.attempt, 3);
  assert.equal(store.registrations[0]!.failure_count, 3);
  assert.equal(store.registrations[0]!.active, false);
  assert.ok(
    store.sqls.some((sql) => /FOR UPDATE OF d SKIP LOCKED/.test(sql)),
    'worker must claim due rows with SKIP LOCKED'
  );
});

test('two replicas never deliver the same in-flight attempt twice', async () => {
  const store = new FakeWebhookStore();
  await dispatchWebhookEvent(store.pool(), {
    type: 'ledger',
    network: 'mainnet',
    data: { ledger: 777 },
    timestamp: new Date('2026-05-01T00:00:00Z'),
  });

  let fetchCount = 0;
  let markStarted!: () => void;
  let releaseFetch!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const deps = {
    lookup: PUBLIC_DNS,
    encryptionKey: 'enc-key',
    fetchFn: (async () => {
      fetchCount += 1;
      markStarted();
      await gate;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch,
  };

  const replicaA = processDueWebhookDeliveries(store.pool(), deps);
  await started;

  // Replica B polls while A holds the row lock: SKIP LOCKED finds nothing due.
  assert.equal(await processDueWebhookDeliveries(store.pool(), deps), 0);
  assert.equal(fetchCount, 1);

  releaseFetch();
  assert.equal(await replicaA, 1);
  assert.equal(fetchCount, 1);
  assert.equal(store.deliveries.length, 1);
  assert.equal(store.deliveries[0]!.status, 'delivered');
  assert.equal((await listWebhookDeliveries(store.pool(), 42)).length, 1);
});

// ── PATCH pause/resume, test delivery, rotation, event catalogue ─────────────
test('WEBHOOK_EVENT_TYPES lists exactly what the dispatcher emits', () => {
  assert.deepEqual(WEBHOOK_EVENT_TYPES.map((e) => e.type), ['ledger', 'events']);
  for (const entry of WEBHOOK_EVENT_TYPES) assert.ok(entry.description.length > 0);
});
test('validateWebhookFilter rejects event types the dispatcher cannot emit', () => {
  assert.throws(() => validateWebhookFilter({ eventTypes: ['payment.received'] }), WebhookValidationError);
  assert.throws(() => validateWebhookFilter({ eventTypes: ['ledger', 'operation.created'] }), WebhookValidationError);
  validateWebhookFilter({ eventTypes: ['ledger'] });
  validateWebhookFilter({ eventTypes: ['events'] });
  validateWebhookFilter({});
});
test('updateWebhook pauses and resumes without touching the secret', async () => {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const row = {
    id: 'wh-1', api_key_id: 7, network: 'mainnet',
    url: 'https://hooks.example.com/stellar',
    secret_ciphertext: encryptWebhookSecret('original-secret', 'key'),
    filter: { eventTypes: ['ledger'] }, active: true, failure_count: 0,
    last_delivery_at: null, created_at: new Date(),
  };
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      if (sql.includes('UPDATE webhook_registrations')) return { rows: [{ ...row, active: params[4] === true }] };
      return { rows: [row] };
    },
  } as unknown as Pool;
  assert.equal((await updateWebhook(fakePool, { apiKeyId: 7, id: 'wh-1', active: false }))?.active, false);
  assert.equal((await updateWebhook(fakePool, { apiKeyId: 7, id: 'wh-1', active: true }))?.active, true);
  const update = seen.find((e) => e.sql.includes('SET url = $3, filter = $4::jsonb, active = $5'));
  assert.ok(update);
  assert.equal(update.params[3], JSON.stringify({ eventTypes: ['ledger'] }));
  assert.equal(await updateWebhook(fakePool, { apiKeyId: 8, id: 'wh-1', active: false }), null);
});
test('sendTestWebhook delivers a signed webhook.test event and records it', async () => {
  const inserts: Array<unknown[]> = [];
  const row = {
    id: 'wh-test', api_key_id: 7, network: 'mainnet',
    url: 'https://hooks.example.com/stellar',
    secret_ciphertext: encryptWebhookSecret('whsec_test', 'key'),
    filter: null, active: true, failure_count: 0,
    last_delivery_at: null, created_at: new Date(),
  };
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO webhook_deliveries')) inserts.push(params);
      return { rows: [row] };
    },
  } as unknown as Pool;
  const result = await sendTestWebhook(fakePool, { apiKeyId: 7, id: 'wh-test' }, {
    lookup: PUBLIC_DNS,
    fetchFn: (async () => new Response('{}', { status: 204 })) as typeof fetch,
    sleep: async () => {},
    maxRetries: 0,
  });
  assert.equal(result?.outcome, 'delivered');
  assert.equal(result?.httpStatus, 204);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]![2], 'webhook.test');
  assert.equal(await sendTestWebhook(fakePool, { apiKeyId: 8, id: 'wh-test' }), null);
});
test('rotateWebhookSecret replaces the stored secret and returns the new one once', async () => {
  const updates: Array<unknown[]> = [];
  const row = {
    id: 'wh-rot', api_key_id: 7, network: 'mainnet',
    url: 'https://hooks.example.com/stellar',
    secret_ciphertext: encryptWebhookSecret('old-secret', 'rotate-key'),
    filter: null, active: true, failure_count: 0,
    last_delivery_at: null, created_at: new Date(),
  };
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SET secret_ciphertext = $3')) updates.push(params);
      return { rows: [row] };
    },
  } as unknown as Pool;
  const rotated = await rotateWebhookSecret(fakePool, { apiKeyId: 7, id: 'wh-rot' }, { encryptionKey: 'rotate-key' });
  assert.ok(rotated);
  assert.notEqual(rotated.secret, 'old-secret');
  assert.ok(rotated.secret.length >= 32);
  assert.equal(decryptWebhookSecret(String(updates[0]![2]), 'rotate-key'), rotated.secret);
  assert.equal(await rotateWebhookSecret(fakePool, { apiKeyId: 8, id: 'wh-rot' }), null);
});
