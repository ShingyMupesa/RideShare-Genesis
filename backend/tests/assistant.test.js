import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { matchIntent } from '../src/ai/assistantKnowledge.js';

// These pin what the Genesis assistant tells users. If a feature changes,
// update the answer in assistantKnowledge.js AND the expectation here.

const ask = (q, ctx = { commissionPct: 10 }) => matchIntent(q, ctx);

describe('Genesis assistant — answers match how the app actually works', () => {
  test('worker and backend copies of the knowledge base are identical', () => {
    const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.equal(read('../src/ai/assistantKnowledge.js'), read('../../worker/src/lib/assistantKnowledge.js'));
  });

  const cases = [
    // [question, expected intent, must match, must NOT match]
    ['I feel unsafe in the car right now', 'emergency', /999.*112/, null],
    ['My driver did not show up', 'no_show', /No-show/, null],
    ['How do I delete my account?', 'delete_account', /yourself/, /isn't self-service/],
    ['Is my driver verified?', 'driver_verification', /Verified Driver/, /isn't built/],
    ['How do I verify my licence as a driver?', 'driver_verification', /licence and vehicle insurance/, null],
    ['How do I become a driver?', 'become_driver', /Offer a Journey/, null],
    ['What is Pro Driver?', 'pro_driver', /lower commission/, null],
    ['What commission do drivers pay?', 'commission', /10%.*keep 90%/, null],
    ['How much does a ride from Westlands to JKIA cost?', 'fares', /sets their own per-seat fare/, null],
    ['Can I pay with M-Pesa?', 'payments', /cash directly to your driver.*test mode/, /pick whichever suits you/],
    ['Is there a wallet?', 'wallet', /no wallet/, null],
    ['I was overcharged', 'refund_dispute', /Dispute/, null],
    ['How do I cancel a booking and get a refund?', 'refund_dispute', /Cancel/, null],
    ['Where do you operate? Is it in Mombasa?', 'coverage', /Kenya.*Nairobi.*Mombasa/, null],
    ['Can I bring my dog?', 'preferences', /pets/, /smoking|luggage/],
    ['How do I log in?', 'password_login', /Log in/, null],
    ['Is my data safe?', 'data_safety', /Privacy Policy/, /Compliance Overview/],
    ['Why did I get matched with this driver?', 'decision_dna', /six factors/, null],
    ['Can I rate my driver?', 'rating', /no star ratings/, null],
    ['How do I install the app?', 'install_app', /no app-store listing/, null],
    ['I need a ride to the airport tomorrow', 'journey_search', /Find a Journey/, null],
  ];

  for (const [q, intent, must, mustNot] of cases) {
    test(`"${q}" → ${intent}`, () => {
      const a = ask(q);
      assert.equal(a.intent, intent);
      assert.match(a.reply, must);
      if (mustNot) assert.doesNotMatch(a.reply, mustNot);
    });
  }

  test('greeting only triggers for a bare greeting, not a question that starts with "hi"', () => {
    assert.equal(ask('Hello!').intent, 'greeting');
    assert.equal(ask('hi, how do I pay for a ride?').intent, 'payments');
  });

  test('commission answer follows the configured rate, including 0%', () => {
    assert.match(ask('What commission do drivers pay?', { commissionPct: 15 }).reply, /15%.*keep 85%/);
    assert.match(ask('What commission do drivers pay?', { commissionPct: 0 }).reply, /no commission/);
  });

  test('Swahili questions get Swahili answers', () => {
    assert.equal(ask('Habari').intent, 'greeting');
    assert.match(ask('Habari').reply, /Mimi ni Genesis/);
    const find = ask('Habari, nawezaje kupata gari?');
    assert.equal(find.intent, 'journey_search');
    assert.match(find.reply, /Fungua "Find a Journey"/);
    assert.match(ask('Nauli ni ngapi?').reply, /nauli/);
    assert.match(ask('Niko hatari, nisaidie').reply, /999 au 112/);
    assert.match(ask('Nataka kuwa dereva').reply, /Kuwa dereva/);
    assert.match(ask('Ninawezaje kulipa?').reply, /pesa taslimu/);
  });

  test('unknown questions get an honest fallback that points to human support', () => {
    const a = ask('What is the capital of France?');
    assert.equal(a.intent, 'general');
    assert.match(a.reply, /WhatsApp/);
    assert.match(ask('Je, mnauza viatu?').reply, /Samahani/);
  });

  test('links point at pages that exist', () => {
    const routes = ['/', '/safety', '/my-journeys', '/data-deletion', '/login', '/register', '/profile', '/offer', '/pro', '/my-disputes', '/browse', '/privacy', '/find'];
    for (const q of ['emergency help', 'delete my account', 'log in', 'sign up', 'verify', 'become a driver', 'pro driver', 'refund', 'how much', 'browse', 'privacy', 'find a ride to JKIA']) {
      const { link } = ask(q);
      if (link) assert.ok(routes.includes(link.href.split('?')[0]), `${q} → ${link.href}`);
    }
  });
});
