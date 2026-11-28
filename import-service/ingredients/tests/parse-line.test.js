// The line parser on its own (no database, no network): runs on any PC, even without .env.
const test = require('node:test');
const assert = require('node:assert');
const { parseLine, nameCandidates, tailCandidates } = require('../backend/services/parse-line');

// the same spellings the units table has (a few are enough here)
const units = new Map([
  ['cup', 'cup'], ['cups', 'cup'], ['tbsp', 'tbsp'], ['tablespoons', 'tbsp'], ['g', 'g'], ['grams', 'g'],
  ['pinch', 'pinch'], ['cloves', 'clove'], ['piece', ''], ['whole', ''], ['pound', 'lb']
]);
const parse = (line) => parseLine(line, units);

test('P1 numbers: whole, decimal, fraction, mixed, unicode, range', () => {
  assert.strictEqual(parse('2 cups rice').quantity, 2);
  assert.strictEqual(parse('1.5 cups rice').quantity, 1.5);
  assert.strictEqual(parse('1/2 cup rice').quantity, 0.5);
  assert.strictEqual(parse('1 1/2 cups rice').quantity, 1.5);
  assert.strictEqual(parse('1½ cups rice').quantity, 1.5);
  assert.strictEqual(parse('2-3 cups rice').quantity, 3);
  assert.strictEqual(parse('2 to 3 cups rice').quantity, 3);
  assert.strictEqual(parse('a pinch of salt').quantity, 1);
});

test('P2 units: spellings, glued to the number, "of", plain count', () => {
  assert.deepStrictEqual(parse('3 tablespoons sugar'), { quantity: 3, unit: 'tbsp', nameText: 'sugar' });
  assert.deepStrictEqual(parse('200g feta, crumbled'), { quantity: 200, unit: 'g', nameText: 'feta' });
  assert.deepStrictEqual(parse('a pinch of salt'), { quantity: 1, unit: 'pinch', nameText: 'salt' });
  assert.deepStrictEqual(parse('2 eggs'), { quantity: 2, unit: '', nameText: 'eggs' });
  assert.deepStrictEqual(parse('whole chicken'), { quantity: null, unit: null, nameText: 'whole chicken' });
});

test('P3 name: notes in brackets and after commas are dropped, prep words tried without', () => {
  assert.strictEqual(parse('1 cup rice (about 200 g)').nameText, 'rice');
  assert.strictEqual(parse('1 onion, finely chopped').nameText, 'onion');
  assert.deepStrictEqual(nameCandidates('chopped onions'), ['chopped onions', 'onions', 'onion']);
  assert.deepStrictEqual(nameCandidates('minced beef'), ['minced beef', 'beef']); // full name is tried first
  // describing words ("mashed", "overripe") are dropped too; plural -> singular
  assert.ok(nameCandidates('mashed overripe bananas').includes('banana'));
  assert.ok(nameCandidates('fresh blueberries').includes('blueberry')); // -ies -> -y
});

test('P3c a comma between describing words does not cut the name off; " - note" is dropped', () => {
  assert.strictEqual(parse('1 pound skinless, boneless chicken breast halves - cubed').nameText, 'boneless chicken breast halves');
  assert.ok(nameCandidates('boneless chicken breast halves').includes('chicken breast'));
  assert.strictEqual(parse('2 (9 inch) unbaked pie crusts').nameText, 'unbaked pie crusts');
  assert.strictEqual(parse('1 onion, finely chopped').nameText, 'onion'); // the usual case still works
});

test('P3b last-resort guesses use the END of the name, longest first; one word has none', () => {
  assert.deepStrictEqual(tailCandidates('smoked sweet paprika'), ['sweet paprika', 'paprika']);
  assert.ok(tailCandidates('wild strawberries').includes('strawberries'));
  assert.deepStrictEqual(tailCandidates('paprika'), []);
});

test('P4 bad numbers are not trusted: 1/0, huge, negative, 1e999', () => {
  assert.strictEqual(parse('1/0 cup sugar').quantity, null);     // division by zero -> no Infinity
  assert.strictEqual(parse('99999 eggs').quantity, null);        // over the 10,000 cap
  assert.strictEqual(parse('-5 eggs').quantity, 5);              // "-" is a list bullet, never a minus sign
  assert.strictEqual(parse('1e999 cups sugar').quantity, 1);     // "1e999" is read as 1, never as Infinity
});

test('P5 attack text comes out harmless (only letters, spaces, \' and - in the name)', () => {
  const sql = parse("1 cup sugar'; DROP TABLE ingredients; --").nameText;
  assert.match(sql, /^[a-z' -]*$/);
  const html = parse('1 cup "onerror=alert(1)" rice').nameText;
  assert.ok(!/[<>"=()]/.test(html));
  assert.ok(parse('2 cups ' + 'x'.repeat(190)).nameText.length <= 60);
});

test('P6 ReDoS: worst-case lines are handled in well under a millisecond each', () => {
  const nasty = [
    '1'.repeat(200), '1/'.repeat(100), '-'.repeat(200), ' '.repeat(199) + 'a',
    '('.repeat(100) + ')'.repeat(100), '1 ' + "'-".repeat(99), 'a'.repeat(200)
  ];
  const start = process.hrtime.bigint();
  for (let i = 0; i < 100; i += 1) for (const line of nasty) parse(line);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 500, `700 nasty lines took ${ms} ms`);
});
