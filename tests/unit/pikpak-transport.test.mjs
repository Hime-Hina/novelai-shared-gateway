import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Agent } from 'node:https';
import { Readable } from 'node:stream';
import { brotliDecompressSync } from 'node:zlib';
import { getPatcher } from 'webdav';
import { PikPakStorage } from '../../server/storage/pikpak-storage.ts';

const original = Buffer.from('synthetic original');
const sha256 = createHash('sha256').update(original).digest('hex');
const image = { key: `images/test/${sha256}`, sha256, byteLength: original.length };

test('PikPak 每次 PUT 独占连接，提前拒绝、断线及成功后都释放，不影响读取', async (t) => {
  const storage = new PikPakStorage({
    url: 'https://dav.invalid/archive/',
    username: 'synthetic',
    password: 'synthetic',
  });
  const agents = new Set();
  const closed = [];
  const bodies = [];
  let attempt = 0;
  const disconnected = Object.assign(new Error('synthetic write failure'), { code: 'EPIPE' });
  getPatcher().patch('fetch', async (address, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    if (options.method === 'PUT') {
      assert.deepEqual(brotliDecompressSync(options.body), original);
      const agent = options.agent(new URL(address));
      assert.ok(agent instanceof Agent);
      assert.equal(agent.keepAlive, false);
      agents.add(agent);
      const destroy = agent.destroy.bind(agent);
      t.mock.method(agent, 'destroy', () => {
        closed.push(agent);
        destroy();
      });
      attempt++;
      if (attempt === 2) {
        throw disconnected;
      }
      if (attempt === 3) {
        agent.sockets.pending = [{ writableLength: 1024, destroy() {} }];
      }
      if (attempt >= 3) {
        return new Response(null, { status: 204 });
      }
    } else {
      assert.equal(options.agent, undefined);
    }
    const body = new Readable({
      read() {},
      destroy(error, done) {
        setImmediate(() => done(error));
      },
    });
    bodies.push(body);
    return { status: 403, statusText: 'Forbidden', body };
  });
  t.after(() => getPatcher().restore('fetch'));
  await assert.rejects(storage.get(image), { status: 403 });
  assert.ok(bodies[0].closed);
  await assert.rejects(storage.put(image, original), { status: 403 });
  assert.ok(bodies[1].closed);
  await assert.rejects(storage.put(image, original), (error) => error === disconnected);
  await assert.rejects(storage.put(image, original), /not confirmed/);
  assert.ok((await storage.put(image, original)) > 0);
  assert.equal(agents.size, 4);
  assert.deepEqual(closed, [...agents]);
});
