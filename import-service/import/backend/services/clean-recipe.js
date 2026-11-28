// Outside data is NEVER trusted. Spoonacular copies text from any website, and a website can
// contain anything (HTML, scripts, huge lists, wrong types). This keeps only the fields we need,
// as plain text with sane sizes, BEFORE anything is shown to the user or saved.

const LIMITS = { title: 120, line: 200, lines: 50, step: 1000, steps: 50, minutes: 1440, servings: 100 };

// STORED XSS: removes HTML tags and turns &amp; etc. back into characters, then drops < > and
// invisible/control characters, so no tag can ever come out of this, whatever the website sent.
function plainText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]{0,500}>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/[<>\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

// a whole number in a sensible range, or null (blocks NaN, negative, 1e308, "10; DROP...")
function wholeNumber(value, max) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= max ? number : null;
}

// Only Spoonacular's own picture server is accepted. Any other link (javascript:, data:, http,
// or a picture on someone else's server that could track who opens the page) becomes "no photo".
// Spoonacular's terms allow keeping this image link.
const IMAGE_HOST = 'img.spoonacular.com';
function imageLink(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const url = new URL(value);
    const ok = url.protocol === 'https:' && url.hostname === IMAGE_HOST && !url.port && !url.username && !url.password;
    return ok ? url.toString() : null;
  } catch {
    return null;
  }
}

function ingredientLines(data) {
  const list = Array.isArray(data.extendedIngredients) ? data.extendedIngredients : [];
  return list
    .map((item) => plainText(item && item.original, LIMITS.line))
    .filter(Boolean)
    .slice(0, LIMITS.lines);
}

// Steps come either as a structured list or as one text block; both become a list of plain strings.
function steps(data) {
  const structured = Array.isArray(data.analyzedInstructions) ? data.analyzedInstructions : [];
  let list = structured
    .flatMap((part) => (part && Array.isArray(part.steps) ? part.steps : []))
    .map((step) => plainText(step && step.step, LIMITS.step));
  if (list.filter(Boolean).length === 0 && typeof data.instructions === 'string') {
    list = data.instructions
      .slice(0, LIMITS.step * LIMITS.steps)
      .split(/<\/(?:li|p)>|\n/i)
      .map((part) => plainText(part, LIMITS.step));
  }
  return list.filter(Boolean).slice(0, LIMITS.steps);
}

// source: the link and website name WE checked (not the one in the answer), for the credit line
function cleanRecipe(data, source) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const recipe = {
    title: plainText(data.title, LIMITS.title),
    servings: wholeNumber(data.servings, LIMITS.servings),
    readyInMinutes: wholeNumber(data.readyInMinutes, LIMITS.minutes),
    image: imageLink(data.image),
    ingredientLines: ingredientLines(data),
    steps: steps(data),
    source: { url: source.url, name: source.host }
  };
  // a page without a title or without ingredients is not a recipe
  return recipe.title && recipe.ingredientLines.length > 0 ? recipe : null;
}

module.exports = { cleanRecipe, plainText, LIMITS, IMAGE_HOST };
