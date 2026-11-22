// Create or edit a recipe (recipe-form.html, or recipe-form.html?id=... to edit).
// Ingredients are typed as 3 boxes (amount, unit, name), so every recipe has structured
// ingredients for the shopping list. The API checks everything again; its error message is
// shown next to the field it is about.
const form = document.querySelector('#recipe-form');
const rows = document.querySelector('#ingredient-rows');
const tagBoxes = document.querySelector('#tag-boxes');
const message = document.querySelector('#message');
const photoInput = document.querySelector('#photo');
const preview = document.querySelector('#photo-preview');

const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PHOTO_MAX = 2 * 1024 * 1024;
const editId = new URLSearchParams(window.location.search).get('id');
let current = null; // the recipe being edited (its version is sent back with the save)

function show(text, kind = '') {
  message.textContent = text;
  message.className = `message ${kind}`.trim();
}

function clearErrors() {
  form.querySelectorAll('.field-error').forEach((element) => { element.textContent = ''; });
  form.querySelectorAll('.field.has-error').forEach((element) => element.classList.remove('has-error'));
}

// Put the API's message next to the field it talks about (or at the bottom).
function fieldError(text) {
  const lower = text.toLowerCase();
  const field = ['title', 'servings', 'ingredient', 'step', 'notes', 'tag', 'photo']
    .find((name) => lower.includes(name) || (name === 'photo' && /jpeg|png|webp|2 mb/.test(lower)));
  const box = field && form.querySelector(`.field[data-field="${field}"]`);
  if (!box) {
    show(text, 'error');
    return;
  }
  box.classList.add('has-error');
  box.querySelector('.field-error').textContent = text;
  box.scrollIntoView({ block: 'center', behavior: 'smooth' });
  show('Please fix the marked field.', 'error');
}

function addIngredientRow(item = { quantity: null, unit: '', name: '' }) {
  const row = document.createElement('div');
  row.className = 'ingredient-row';
  const amount = document.createElement('input');
  amount.type = 'number';
  amount.min = '0.01';
  amount.max = '10000';
  amount.step = '0.01';
  amount.placeholder = 'amount';
  amount.value = item.quantity === null ? '' : String(item.quantity);
  amount.setAttribute('aria-label', 'Amount');
  const unit = document.createElement('input');
  unit.maxLength = 15;
  unit.placeholder = 'unit (g, cup...)';
  unit.value = item.unit;
  unit.setAttribute('aria-label', 'Unit');
  const name = document.createElement('input');
  name.maxLength = 60;
  name.placeholder = 'ingredient';
  name.value = item.name;
  name.setAttribute('aria-label', 'Ingredient name');
  if (item.ingredientId) row.dataset.ingredientId = item.ingredientId; // keep the dictionary id on edit
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'button-quiet';
  remove.textContent = '✕';
  remove.setAttribute('aria-label', 'Remove this ingredient');
  remove.addEventListener('click', () => row.remove());
  // a changed name gets a new id from the server
  name.addEventListener('change', () => { delete row.dataset.ingredientId; });
  row.append(amount, unit, name, remove);
  rows.append(row);
  return row;
}

function readIngredients() {
  return [...rows.querySelectorAll('.ingredient-row')]
    .map((row) => {
      const [amount, unit, name] = row.querySelectorAll('input');
      const item = {
        name: name.value.trim(),
        quantity: amount.value.trim() === '' ? null : Number(amount.value),
        unit: unit.value.trim()
      };
      if (row.dataset.ingredientId) item.ingredientId = row.dataset.ingredientId;
      return item;
    })
    .filter((item) => item.name !== '');
}

async function loadTags(selected = []) {
  const tags = await api('/tags');
  tagBoxes.replaceChildren(...tags.map((tag) => {
    const label = document.createElement('label');
    label.className = 'tag-box';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = tag.id;
    box.checked = selected.includes(tag.id);
    const text = document.createElement('span');
    text.textContent = tag.name;
    label.append(box, text);
    return label;
  }));
  if (tags.length === 0) tagBoxes.textContent = 'No tags yet.';
}

function readBody() {
  return {
    title: document.querySelector('#title').value,
    servings: Number(document.querySelector('#servings').value),
    ingredients: readIngredients(),
    steps: document.querySelector('#steps').value.split('\n').map((line) => line.trim()).filter(Boolean),
    notes: document.querySelector('#notes').value,
    tagIds: [...tagBoxes.querySelectorAll('input:checked')].map((box) => box.value)
  };
}

// Photo: ask the API for an upload link (it checks type and size), PUT the file straight to S3,
// then save the photo's name on the recipe.
async function uploadPhoto(recipe) {
  const file = photoInput.files[0];
  if (!file) return recipe;
  const link = await api(`/recipes/${encodeURIComponent(recipe.id)}/image`, {
    method: 'POST', body: { contentType: file.type, size: file.size }
  });
  let upload;
  try {
    upload = await fetch(link.uploadUrl, { method: 'PUT', headers: link.headers, body: file });
  } catch {
    upload = null; // network or CORS refusal: the browser gives no details
  }
  if (!upload || !upload.ok) {
    throw new Error('The recipe is saved, but the photo could not be uploaded. Press "Save recipe" to try the photo again.');
  }
  return api(`/recipes/${encodeURIComponent(recipe.id)}`, {
    method: 'PATCH', body: { version: recipe.version, imageKey: link.imageKey }
  });
}

photoInput.addEventListener('change', () => {
  clearErrors();
  const file = photoInput.files[0];
  preview.hidden = true;
  if (!file) return;
  if (!PHOTO_TYPES.includes(file.type)) {
    fieldError('The photo must be JPEG, PNG or WebP.');
    photoInput.value = '';
    return;
  }
  if (file.size > PHOTO_MAX) {
    fieldError('The photo can be at most 2 MB.');
    photoInput.value = '';
    return;
  }
  preview.src = URL.createObjectURL(file);
  preview.hidden = false;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearErrors();
  const body = readBody();
  if (body.ingredients.length === 0) {
    fieldError('A recipe needs at least one ingredient.');
    return;
  }
  show('Saving...');
  try {
    let saved = current
      ? await api(`/recipes/${encodeURIComponent(current.id)}`, { method: 'PATCH', body: { ...body, version: current.version } })
      : await api('/recipes', { method: 'POST', body });
    current = saved;
    saved = await uploadPhoto(saved);
    // the server removed hidden location data from the photo: tell the user on the next page
    const cleaned = saved.photoPrivacy && saved.photoPrivacy.locationRemoved ? '&photo=location-removed' : '';
    window.location.href = `recipe.html?id=${encodeURIComponent(saved.id)}${cleaned}`;
  } catch (error) {
    if (error.status === 409 && error.code === 'VERSION_CONFLICT') {
      show('This recipe was changed in another tab. Reload the page to see the latest version.', 'error');
    } else if (error.status === 413 || error.status === 415) {
      fieldError(error.message);
    } else {
      fieldError(error.message);
    }
  }
});

document.querySelector('#add-ingredient').addEventListener('click', () => addIngredientRow().querySelector('input').focus());

async function start() {
  try {
    if (editId) {
      current = await api(`/recipes/${encodeURIComponent(editId)}`);
      document.querySelector('#form-title').textContent = `Edit: ${current.title}`;
      document.title = 'Edit recipe | Recipe Organizer';
      document.querySelector('#title').value = current.title;
      document.querySelector('#servings').value = String(current.servings);
      document.querySelector('#steps').value = current.steps.join('\n');
      document.querySelector('#notes').value = current.notes;
      current.ingredients.forEach(addIngredientRow);
      document.querySelector('#cancel').href = `recipe.html?id=${encodeURIComponent(current.id)}`;
      if (current.imageUrl) {
        preview.src = current.imageUrl;
        preview.hidden = false;
      }
      await loadTags(current.tagIds);
    } else {
      addIngredientRow();
      addIngredientRow();
      await loadTags();
    }
  } catch (error) {
    show(error.status === 404 ? 'This recipe does not exist (or is not yours).' : error.message, 'error');
  }
}

requireLogin(start);
