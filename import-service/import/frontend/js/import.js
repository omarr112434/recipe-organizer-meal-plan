// Import page: paste a link -> check and fix the draft -> save it to the recipe library.
// This page only SHOWS things; every rule (limits, ownership, matching) is checked by the backend.

const $ = (selector) => document.querySelector(selector);
const DRAFT_KEY = 'importDraftId'; // lets a page reload continue the same draft

let draft = null;     // the draft as the server last sent it
let units = [''];     // unit codes for the drop-down ('' = pieces)
const knownNames = new Map(); // ingredient name -> id, from the search box

// ------------------------------------------------------------------------------- show the draft

function showDraft(data) {
  draft = data;
  try { sessionStorage.setItem(DRAFT_KEY, data.id); } catch { /* storage blocked */ }

  // credit to the original website (Spoonacular's terms). Only our own checked https link is used.
  const source = $('#source-line');
  source.replaceChildren('Imported from ');
  const link = make('a', '', data.source.name);
  link.href = data.source.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer nofollow';
  source.append(link);

  // the recipe photo (the server only ever sends Spoonacular's picture server, or none)
  $('#photo-box').hidden = !data.image;
  if (data.image) $('#photo').src = data.image;
  else $('#photo').removeAttribute('src');

  $('#warnings').hidden = data.warnings.length === 0;
  $('#warning-list').replaceChildren(...data.warnings.map((text) => make('li', '', text)));

  $('#title').value = data.title;
  $('#servings').value = data.servings ?? '';
  $('#notes').value = data.notes || '';
  $('#ingredient-list').replaceChildren(...data.ingredients.map(ingredientRow));
  $('#step-list').replaceChildren(...data.steps.map(stepRow));
  renumberSteps();
  showText($('#expiry'), `This draft is kept until ${new Date(data.expiresAt).toLocaleTimeString()}, then it is deleted.`);

  $('#draft-panel').hidden = false;
  $('#done-panel').hidden = true;
}

const STATUS = {
  exact: ['Matched', 'tag-exact'],
  similar: ['Check this', 'tag-similar'],
  none: ['Not recognised', 'tag-none']
};

function statusTag(match) {
  const [text, className] = STATUS[match] || STATUS.none;
  return make('span', `tag ${className}`, text);
}

function ingredientRow(item = { line: '', quantity: null, unit: '', name: '', ingredientId: null, match: 'none' }) {
  const row = make('div', 'ingredient-row');
  row.dataset.ingredientId = item.ingredientId || '';
  row.dataset.line = item.line || '';

  const amount = make('input');
  amount.type = 'number';
  amount.min = '0.01'; // the Recipe Library keeps 2 decimals
  amount.step = 'any';
  amount.placeholder = 'Amount';
  amount.value = item.quantity ?? '';
  amount.className = 'amount';
  amount.setAttribute('aria-label', 'Amount');

  const unit = make('select', 'unit');
  unit.setAttribute('aria-label', 'Unit');
  for (const code of units) {
    const option = make('option', '', code || 'pieces');
    option.value = code;
    option.selected = code === item.unit;
    unit.append(option);
  }

  const name = make('input', 'name');
  name.value = item.name || '';
  name.placeholder = 'Ingredient';
  name.setAttribute('list', 'ingredient-names');
  name.setAttribute('aria-label', 'Ingredient');
  name.maxLength = 60;

  let tag = statusTag(item.match);
  name.addEventListener('input', debounce(() => searchNames(name.value)));
  name.addEventListener('change', () => {
    // picked from the list -> matched; typed freely -> not recognised until picked
    const id = knownNames.get(name.value.trim().toLowerCase());
    row.dataset.ingredientId = id || '';
    const fresh = statusTag(id ? 'exact' : 'none');
    tag.replaceWith(fresh);
    tag = fresh;
  });

  const remove = make('button', 'icon-button', '×');
  remove.type = 'button';
  remove.title = 'Remove this ingredient';
  remove.addEventListener('click', () => row.remove());

  row.append(amount, unit, name, tag, remove);
  if (item.line) row.append(make('div', 'original', `From the page: ${item.line}`));
  return row;
}

function stepRow(text = '') {
  const row = make('div', 'step-row');
  const box = make('textarea');
  box.value = text;
  box.maxLength = 500;
  box.setAttribute('aria-label', 'Step');
  const remove = make('button', 'icon-button', '×');
  remove.type = 'button';
  remove.title = 'Remove this step';
  remove.addEventListener('click', () => { row.remove(); renumberSteps(); });
  row.append(make('span', 'number'), box, remove);
  return row;
}

function renumberSteps() {
  document.querySelectorAll('#step-list .number').forEach((cell, index) => { cell.textContent = `${index + 1}.`; });
}

// autocomplete: fills the shared <datalist> with matching ingredient names
async function searchNames(text) {
  const query = text.trim();
  if (query.length < 2 || !/^[\p{L} '-]+$/u.test(query)) return;
  try {
    const { ingredients } = await api('GET', `/api/ingredients?search=${encodeURIComponent(query)}`);
    const options = ingredients.map((item) => {
      knownNames.set(item.name.toLowerCase(), item.id);
      const option = make('option');
      option.value = item.name;
      return option;
    });
    $('#ingredient-names').replaceChildren(...options);
  } catch {
    // the search is only a helper: ignore errors here
  }
}

// ------------------------------------------------------------------------------- read the form

function readForm() {
  const ingredients = [...document.querySelectorAll('.ingredient-row')].map((row) => {
    const amount = row.querySelector('.amount').value;
    const item = {
      name: row.querySelector('.name').value.trim(),
      quantity: amount === '' ? null : Number(amount),
      unit: row.querySelector('.unit').value,
      ingredientId: row.dataset.ingredientId || null
    };
    if (row.dataset.line) item.line = row.dataset.line;
    return item;
  });
  const steps = [...document.querySelectorAll('#step-list textarea')].map((box) => box.value.trim()).filter(Boolean);
  const servings = $('#servings').value;

  const changes = { title: $('#title').value.trim(), notes: $('#notes').value.trim(), ingredients, steps };
  if (servings !== '') changes.servings = Number(servings);
  return changes;
}

async function saveChanges() {
  const { draft: saved } = await api('PATCH', `/api/import/drafts/${draft.id}`, readForm());
  showDraft(saved);
}

// ------------------------------------------------------------------------------- buttons

function busy(button, on) {
  button.disabled = on;
}

// With the import queue the server answers at once with a draft that says "reading": the worker reads
// the page in the background. Ask every 2 seconds until it is ready ("draft") or could not be read
// ("failed"); give up after 60 seconds (the draft stays saved, a page reload asks again).
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitUntilRead(found) {
  let current = found;
  try { sessionStorage.setItem(DRAFT_KEY, current.id); } catch { /* storage blocked */ }
  for (let waited = 0; current.status === 'reading' && waited < 60000; waited += 2000) {
    showText($('#link-message'), 'Reading the recipe... this takes a few seconds.');
    await sleep(2000);
    current = (await api('GET', `/api/import/drafts/${encodeURIComponent(current.id)}`)).draft;
  }
  if (current.status === 'draft') {
    showText($('#link-message'), '');
    showDraft(current);
    return;
  }
  if (current.status === 'failed') {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* nothing */ }
    showText($('#link-message'), current.error || 'This recipe could not be read. Please try another link.');
    return;
  }
  showText($('#link-message'), 'This is taking longer than usual. Reload the page in a minute to see your draft.');
}

$('#link-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button');
  showText($('#link-message'), '');
  busy(button, true);
  showText(button, 'Reading...');
  try {
    const { draft: created } = await api('POST', '/api/import', { url: $('#link').value.trim() });
    if (created.status === 'reading') await waitUntilRead(created);
    else showDraft(created);
    $('#link').value = '';
  } catch (error) {
    showText($('#link-message'), error.message);
  } finally {
    busy(button, false);
    showText(button, 'Read recipe');
  }
});

$('#save-draft').addEventListener('click', async (event) => {
  showText($('#draft-message'), '');
  busy(event.target, true);
  try {
    await saveChanges();
    showText($('#draft-message'), 'Changes saved.');
  } catch (error) {
    showText($('#draft-message'), error.message);
  } finally {
    busy(event.target, false);
  }
});

$('#save-recipe').addEventListener('click', async (event) => {
  showText($('#draft-message'), '');
  busy(event.target, true);
  try {
    await saveChanges(); // the latest edits first, then save
    await api('POST', `/api/import/drafts/${draft.id}/confirm`);
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* nothing */ }
    draft = null;
    $('#draft-panel').hidden = true;
    $('#done-panel').hidden = false;
  } catch (error) {
    showText($('#draft-message'), error.message);
  } finally {
    busy(event.target, false);
  }
});

$('#discard').addEventListener('click', async () => {
  if (!window.confirm('Throw this draft away?')) return;
  try {
    await api('DELETE', `/api/import/drafts/${draft.id}`);
  } catch {
    // already gone: nothing to do
  }
  try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* nothing */ }
  draft = null;
  $('#draft-panel').hidden = true;
});

$('#remove-photo').addEventListener('click', async () => {
  showText($('#draft-message'), '');
  try {
    showDraft((await api('PATCH', `/api/import/drafts/${draft.id}`, { image: null })).draft);
  } catch (error) {
    showText($('#draft-message'), error.message);
  }
});

$('#add-ingredient').addEventListener('click', () => $('#ingredient-list').append(ingredientRow()));
$('#add-step').addEventListener('click', () => { $('#step-list').append(stepRow()); renumberSteps(); });
$('#import-another').addEventListener('click', () => { $('#done-panel').hidden = true; $('#link').focus(); });
$('#logout-button').addEventListener('click', () => window.authLogout());

// ------------------------------------------------------------------------------- start

async function start() {
  if (!readToken()) {
    showText($('#link-message'), 'Checking your login...'); // auth-refresh.js gets a token and reloads
    return;
  }
  try {
    units = (await api('GET', '/api/ingredients/options')).units;
  } catch {
    // keep the default list
  }
  let savedId = null;
  try { savedId = sessionStorage.getItem(DRAFT_KEY); } catch { /* nothing */ }
  if (savedId) {
    try {
      const saved = (await api('GET', `/api/import/drafts/${encodeURIComponent(savedId)}`)).draft;
      if (saved.status === 'reading' || saved.status === 'failed') await waitUntilRead(saved);
      else showDraft(saved);
    } catch {
      try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* nothing */ }
    }
  }
}

start();
