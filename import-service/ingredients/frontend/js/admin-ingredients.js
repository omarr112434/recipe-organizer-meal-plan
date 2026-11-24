// Admin page for the ingredient dictionary: add, rename, change unit/category, other names, delete.
// This page only SHOWS things. The backend checks "is this an admin?" on every request
// (401 / 403 otherwise), so changing this file in the browser gives no extra power.

const $ = (selector) => document.querySelector(selector);
const BASE = '/api/admin/ingredients';

let page = 1;
let search = '';
let category = '';
let units = [''];
let categories = [];

function say(text) {
  showText($('#message'), text);
}

// adds the choices to a drop-down, then picks one ('' unit = counted pieces)
function fill(box, values, chosen) {
  for (const value of values) {
    const option = make('option', '', value || 'pieces');
    option.value = value;
    box.append(option);
  }
  box.value = chosen;
  return box;
}

function select(values, chosen, label) {
  const box = make('select');
  box.setAttribute('aria-label', label);
  return fill(box, values, chosen);
}

// one table row per ingredient
function row(item) {
  const tr = make('tr');

  // name: editable text box
  const name = make('input');
  name.value = item.name;
  name.maxLength = 60;
  name.setAttribute('aria-label', `Name of ${item.name}`);
  const nameCell = make('td');
  nameCell.append(name, make('div', 'hint', item.id));
  if (item.locked) nameCell.append(make('span', 'tag tag-locked', 'Locked: used by meal plans'));

  const unit = select(units, item.defaultUnit, `Unit of ${item.name}`);
  const cat = select(categories, item.category, `Category of ${item.name}`);
  const unitCell = make('td');
  unitCell.append(unit);
  const catCell = make('td');
  catCell.append(cat);

  // other names: a chip per name with a remove button, plus a small "add" box
  const aliasCell = make('td');
  for (const alias of item.aliases) {
    const chip = make('span', 'chip', alias);
    const remove = make('button', '', '×');
    remove.type = 'button';
    remove.title = `Remove "${alias}"`;
    remove.addEventListener('click', () => change('DELETE', `/${item.id}/aliases/${encodeURIComponent(alias)}`, undefined, `Removed "${alias}".`));
    chip.append(remove);
    aliasCell.append(chip);
  }
  const addForm = make('form', 'inline-form');
  const aliasInput = make('input');
  aliasInput.placeholder = 'add other name';
  aliasInput.maxLength = 60;
  aliasInput.setAttribute('aria-label', `Add another name for ${item.name}`);
  const addButton = make('button', 'button-small', 'Add');
  addForm.append(aliasInput, addButton);
  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    change('POST', `/${item.id}/aliases`, { alias: aliasInput.value }, 'Other name added.');
  });
  aliasCell.append(addForm);

  // actions: save the row's changes, delete (not for locked ones)
  const actionCell = make('td');
  const save = make('button', 'button-small', 'Save');
  save.type = 'button';
  save.addEventListener('click', () => {
    const changes = {};
    if (name.value.trim() !== item.name) changes.name = name.value.trim();
    if (unit.value !== item.defaultUnit) changes.defaultUnit = unit.value;
    if (cat.value !== item.category) changes.category = cat.value;
    if (Object.keys(changes).length === 0) return say('Nothing changed.');
    change('PATCH', `/${item.id}`, changes, `${item.name} saved.`);
  });
  const remove = make('button', 'button-danger', 'Delete');
  remove.type = 'button';
  remove.disabled = item.locked;
  remove.addEventListener('click', () => {
    if (window.confirm(`Delete ${item.name}? Recipes that use it will no longer match it.`)) {
      change('DELETE', `/${item.id}`, undefined, `${item.name} deleted.`);
    }
  });
  actionCell.append(save, remove);

  tr.append(nameCell, unitCell, catCell, aliasCell, actionCell);
  return tr;
}

// runs one change, shows the result, reloads the list
async function change(method, path, body, doneText) {
  try {
    await api(method, `${BASE}${path}`, body);
    say(doneText);
    await load();
  } catch (error) {
    say(error.message);
  }
}

async function load() {
  try {
    const params = new URLSearchParams({ page: String(page) });
    if (search) params.set('search', search);
    if (category) params.set('category', category);
    const data = await api('GET', `${BASE}?${params}`);
    $('#ingredient-body').replaceChildren(...data.ingredients.map(row));
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    showText($('#page-info'), `Page ${data.page} of ${pages} (${data.total} ingredients)`);
    $('#prev-page').disabled = page <= 1;
    $('#next-page').disabled = page >= pages;
  } catch (error) {
    $('#ingredient-body').replaceChildren();
    say(error.message); // e.g. "You do not have permission to do this." for a normal user
  }
}

$('#create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const aliases = $('#new-aliases').value.split(',').map((text) => text.trim()).filter(Boolean);
  try {
    const { ingredient } = await api('POST', BASE, {
      name: $('#new-name').value.trim(),
      defaultUnit: $('#new-unit').value,
      category: $('#new-category').value,
      aliases
    });
    showText($('#create-message'), `${ingredient.name} added (${ingredient.id}).`);
    event.target.reset();
    await load();
  } catch (error) {
    showText($('#create-message'), error.message);
  }
});

$('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  search = $('#search').value.trim();
  category = $('#filter-category').value;
  page = 1;
  say('');
  load();
});
$('#prev-page').addEventListener('click', () => { page -= 1; load(); });
$('#next-page').addEventListener('click', () => { page += 1; load(); });
$('#logout-button').addEventListener('click', () => window.authLogout());

async function start() {
  if (!readToken()) {
    say('Checking your login...'); // auth-refresh.js gets a token and reloads
    return;
  }
  try {
    ({ units, categories } = await api('GET', '/api/ingredients/options'));
  } catch {
    // keep the defaults
  }
  fill($('#new-unit'), units, 'g');
  fill($('#new-category'), categories, 'other');
  fill($('#filter-category'), categories, ''); // keeps "All categories" first and chosen
  load();
}

start();
