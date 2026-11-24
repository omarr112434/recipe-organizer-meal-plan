// Turns ONE ingredient line into { quantity, unit, nameText }. Pure function: no database, no network.
//   "1 1/2 cups chopped onions"  ->  { quantity: 1.5, unit: 'cup', nameText: 'chopped onions' }
//   "200g feta, crumbled"        ->  { quantity: 200, unit: 'g',   nameText: 'feta' }
//
// SECURITY (ReDoS): every regex here is short, anchored and has no nested repeats like (a+)+,
// so its run time grows in a straight line with the text. The line is also at most 200 characters
// (checked before this runs), so a crafted line can't freeze the server.

const MAX_QUANTITY = 10000; // nobody needs 10,001 eggs: bigger numbers are treated as "no quantity"

const FRACTIONS = { '¼': '1/4', '½': '1/2', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8' };

// Words that only describe how to cut/cook it. Tried WITH them first ("minced beef" is a real name),
// then without them ("chopped onions" -> "onions").
const PREP_WORDS = new Set([
  'chopped', 'finely', 'roughly', 'coarsely', 'diced', 'sliced', 'thinly', 'grated', 'crumbled', 'fresh',
  'freshly', 'frozen', 'dried', 'minced', 'crushed', 'peeled', 'cubed', 'shredded', 'melted', 'softened',
  'beaten', 'large', 'small', 'medium', 'ripe', 'cooked', 'boiled', 'raw', 'halved', 'quartered', 'trimmed',
  'rinsed', 'drained', 'washed', 'packed', 'heaped', 'level', 'ground', 'to', 'taste', 'optional', 'about',
  'mashed', 'overripe', 'very', 'sifted', 'toasted', 'roasted', 'pitted', 'seeded', 'deseeded', 'lightly',
  'room', 'temperature', 'cold', 'warm', 'hot', 'chilled', 'divided', 'extra', 'plus', 'more', 'for',
  'serving', 'garnish', 'unsalted', 'salted', 'skinless', 'boneless', 'whole', 'firmly', 'generous', 'scant',
  'unbaked', 'halves', 'refrigerated', 'prepared'
]);

// Makes the text plain and predictable before reading it.
function cleanText(line) {
  return line
    .replace(/[¼½¾⅓⅔⅛⅜⅝⅞]/g, (char) => ` ${FRACTIONS[char]}`) // "1½" -> "1 1/2"
    .normalize('NFKD')                // look-alike / full-width characters -> plain ones
    .replace(/[̀-ͯ]/g, '')  // "jalapeño" -> "jalapeno"
    .replace(/⁄/g, '/')          // fraction slash -> normal slash
    .toLowerCase()
    .replace(/\([^()]*\)/g, ' ')      // drop notes in brackets: "(about 200 g)"
    .replace(/[^a-z0-9./ ',-]/g, ' ') // keep only letters, digits and . / ' , - (anything else is ignored)
    .replace(/(\d)([a-z])/g, '$1 $2') // "200g" -> "200 g"
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*. ]+/, '');         // list bullets: "- 2 eggs"
}

// A valid quantity is a real, positive, not absurd number (blocks NaN, Infinity, 1/0, 1e999...).
function safeNumber(value) {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_QUANTITY) return null;
  return Math.round(value * 1000) / 1000;
}

function readSimple(word) {
  if (word === undefined) return null;
  if (/^\d{1,5}(\.\d{1,3})?$/.test(word)) return Number(word);
  const fraction = /^(\d{1,4})\/(\d{1,4})$/.exec(word);
  if (fraction) return Number(fraction[2]) === 0 ? null : Number(fraction[1]) / Number(fraction[2]);
  if (word === 'a' || word === 'an' || word === 'one') return 1;
  return null;
}

// Reads the quantity at words[0..]. Returns { value, next } (next = index of the first word after it).
function readQuantity(words) {
  // a range written as one word: "2-3" -> the larger number (enough for the shopping list)
  const range = /^(\d{1,5}(?:\.\d{1,3})?)-(\d{1,5}(?:\.\d{1,3})?)$/.exec(words[0] || '');
  if (range) return { value: Math.max(Number(range[1]), Number(range[2])), next: 1 };

  const first = readSimple(words[0]);
  if (first === null) return { value: null, next: 0 };
  let value = first;
  let next = 1;

  // "1 1/2" -> 1.5
  if (/^\d+$/.test(words[0]) && /^\d{1,4}\/\d{1,4}$/.test(words[1] || '')) {
    const part = readSimple(words[1]);
    if (part !== null) {
      value += part;
      next = 2;
    }
  }
  // "2 - 3", "2 to 3", "2 or 3" -> the larger number
  if (['-', 'to', 'or'].includes(words[next])) {
    const upper = readSimple(words[next + 1]);
    if (upper !== null) {
      value = Math.max(value, upper);
      next += 2;
    }
  }
  return { value, next };
}

// units: Map of every spelling -> unit code (from the database), e.g. 'tablespoons' -> 'tbsp'
function parseLine(line, units) {
  const words = cleanText(line).split(' ').filter(Boolean);
  const { value, next } = readQuantity(words);
  let index = next;

  let unit = null;
  const unitWord = (words[index] || '').replace(/\.$/, ''); // "tbsp." -> "tbsp"
  // a count word ("whole", "piece") is only a unit after a number: "whole chicken" stays a name
  if (unitWord && units.has(unitWord) && !(units.get(unitWord) === '' && value === null)) {
    unit = units.get(unitWord);
    index += 1;
    if (words[index] === 'of') index += 1; // "a pinch of salt"
  }

  // The name is the first PART (split at commas and " - " notes) that has a real ingredient word in it:
  //   "onion, finely chopped"                            -> "onion"
  //   "skinless, boneless chicken breast halves - cubed" -> "boneless chicken breast halves"
  //     ("skinless" alone is only a describing word, so the next part is used)
  const parts = words.slice(index).join(' ').split(/,| - /);
  const namePart = parts.find((part) => withoutPrepWords(part.trim()).replace(/[^a-z]/g, '') !== '') || parts[0];
  const nameText = namePart
    .replace(/[^a-z' -]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-' ]+|[-' ]+$/g, '')
    .slice(0, 60);

  const quantity = value === null ? null : safeNumber(value);
  // "2 eggs" has a number but no unit: that is a plain count (unit '' = pieces, same as Meal Plan)
  if (quantity !== null && unit === null) unit = '';

  return { quantity, unit, nameText };
}

// Singular forms to try: "berries" -> "berry", "tomatoes" -> "tomato", "bananas" -> "banana".
function singulars(name) {
  const out = [];
  if (name.endsWith('ies')) out.push(`${name.slice(0, -3)}y`);
  if (name.endsWith('es')) out.push(name.slice(0, -2));
  if (name.endsWith('s')) out.push(name.slice(0, -1));
  return out;
}

const withoutPrepWords = (nameText) => nameText.split(' ').filter((word) => !PREP_WORDS.has(word)).join(' ');

// The names to try, in order: as written, without prep words, then singular.
function nameCandidates(nameText) {
  const candidates = [nameText];
  const bare = withoutPrepWords(nameText);
  if (bare && bare !== nameText) candidates.push(bare);
  candidates.push(...singulars(bare || nameText));
  return [...new Set(candidates)].filter((name) => name.length >= 2);
}

// Last resort, when no full name matched: the END of the name. In English the ingredient itself
// is usually the last word(s): "wild blueberries" -> "blueberries", "smoked sweet paprika" ->
// "sweet paprika" -> "paprika". Longest ending first. A match found this way is only a GUESS
// ("Check this" on the page), because "cream cheese" is not the same as "cheese".
function tailCandidates(nameText) {
  const words = (withoutPrepWords(nameText) || nameText).split(' ').filter(Boolean);
  const out = [];
  for (let start = 1; start < words.length; start += 1) {
    const tail = words.slice(start).join(' ');
    out.push(tail, ...singulars(tail));
  }
  return [...new Set(out)].filter((name) => name.length >= 3);
}

module.exports = { parseLine, nameCandidates, tailCandidates, cleanText, MAX_QUANTITY };
