const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { routeTools } = require('../brain/toolRouter');
const { createChannelMessageWorker } = require('../services/channelMessageWorker.service');
const { faqs } = require('../data/knowledge/teviq-workspace-knowledge.json');

const brand = { brandId: 'teviq' };
const faq = faqs.find(row => row.question === 'How many credits are included in my workspace?');
const fallback = 'I can’t verify that information right now. Please contact Teviq support.';

process.env.SUPABASE_URL = 'https://faq-test.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic';

for (const [firstChannel, secondChannel, transportHonorsAbort] of [
  ['whatsapp', 'instagram', false],
  ['instagram', 'whatsapp', true]
]) {
  test(`a stalled ${firstChannel} lookup releases the next ${secondChannel} message`, { timeout: 8000 }, async (t) => {
    const signals = [];
    let rejectStalledBody;
    t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
      const target = new URL(url);
      assert.equal(target.origin, 'https://faq-test.invalid');
      assert.equal(target.pathname, '/rest/v1/structured_knowledge');
      assert.equal(target.searchParams.get('brand_id'), 'eq.teviq');
      assert.equal(target.searchParams.get('type'), 'eq.faq');
      assert(signal instanceof AbortSignal);
      signals.push(signal);
      if (signals.length === 1) {
        if (transportHonorsAbort) {
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        // Model a transport that supplies headers and stalls on the body,
        // even after cancellation is requested.
        return {
          ok: true,
          text: () => new Promise((resolve, reject) => { rejectStalledBody = reject; })
        };
      }
      return Response.json([{ brand_id: 'teviq', type: 'faq', ...faq }]);
    });

    const pending = [firstChannel, secondChannel].map(channel => ({
      id: `synthetic-${channel}`,
      brand_id: brand.brandId,
      account_id: `account-${channel}`,
      customer_id: `customer-${channel}`,
      event_at: new Date().toISOString(),
      message: faq.question,
      channel
    }));
    const deliveries = [];
    const transitions = [];
    const errors = [];
    const adapter = channel => ({
      resolve: async () => brand,
      send: async (event, connection, reply) => {
        assert.equal(event.channel, channel);
        deliveries.push([channel, reply]);
      }
    });
    const worker = createChannelMessageWorker({
      inbox: {
        claimChannelMessage: async () => pending.shift(),
        transitionChannelMessage: async (event, status) => { transitions.push([event.channel, status]); }
      },
      processMessage: async ({ brandId, message, channel }) => {
        assert.equal(brandId, brand.brandId);
        const result = await routeTools({ brand, message, channel, intent: 'general_faq' });
        assert.equal(result.allowAI, false);
        assert.equal(result.source, 'system');
        return result;
      },
      whatsapp: adapter('whatsapp'),
      instagram: adapter('instagram'),
      report: (...error) => { errors.push(error); }
    });

    await worker.drain();
    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, true, 'the stalled request must receive a cancellation signal');
    assert.equal(signals[1].aborted, false, 'a prompt response must complete normally');

    // A rejection arriving after the deadline must not create another
    // delivery or an unhandled rejection under the strict CI invocation.
    rejectStalledBody?.(new Error('late synthetic body rejection'));
    await nextTurn();
    await worker.drain();
    assert.deepEqual(deliveries, [[firstChannel, fallback], [secondChannel, faq.answer]]);
    assert.deepEqual(transitions, [firstChannel, secondChannel]
      .flatMap(channel => ['ready', 'sending', 'sent'].map(status => [channel, status])));
    assert.deepEqual(errors, []);
  });
}
