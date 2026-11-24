// Recipe list: search by title, ingredient and tag, 20 per page, photo thumbnails, and tag management.
// Everything from the API is user input, so it is only ever shown with textContent (no XSS).
const cards = document.querySelector('#recipe-cards');
const empty = document.querySelector('#empty');
const message = document.querySelector('#message');
const tagMessage = document.querySelector('#tag-message');
const tagSelect = document.querySelector('#search-tag');
const tagList = document.querySelector('#tag-list');
const prevPage = document.querySelector('#prev-page');
const nextPage = document.querySelector('#next-page');
const pageInfo = document.querySelector('#page-info');

const PAGE_SIZE = 20;
let page = 1;
let tags = [];

function show(element, text, kind = '') {
  element.textContent = text;
  element.className = `message ${kind}`.trim();
}

function query() {
  const params = new URLSearchParams();
  const q = document.querySelector('#search-q').value.trim();
  const ingredient = document.querySelector('#search-ingredient').value.trim();
  if (q) params.set('q', q);
  if (ingredient) params.set('ingredient', ingredient);
  if (tagSelect.value) params.set('tag', tagSelect.value);
  if (page > 1) params.set('page', String(page));
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function loadRecipes() {
  try {
    const recipes = await api(`/recipes${query()}`);
    renderRecipes(recipes);
    show(message, '');
  } catch (error) {
    show(message, error.message, 'error');
  }
}

function renderRecipes(recipes) {
  empty.hidden = recipes.length > 0 || page > 1;
  cards.replaceChildren(...recipes.map(renderCard));
  prevPage.disabled = page === 1;
  nextPage.disabled = recipes.length < PAGE_SIZE;
  pageInfo.textContent = page > 1 || recipes.length === PAGE_SIZE ? `Page ${page}` : '';
}

function renderCard(recipe) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.className = 'recipe-card';
  link.href = `recipe.html?id=${encodeURIComponent(recipe.id)}`;

  if (recipe.imageUrl) {
    const img = document.createElement('img');
    img.referrerPolicy = 'no-referrer'; // an imported photo comes from Spoonacular: don't tell it our pages
    img.src = recipe.imageUrl; // a presigned link made by the API (10 minutes), or the checked Spoonacular link
    img.alt = '';
    img.className = 'recipe-thumb';
    link.append(img);
  } else {
    const placeholder = document.createElement('span');
    placeholder.className = 'recipe-thumb placeholder';
    placeholder.textContent = '🍲';
    link.append(placeholder);
  }

  const title = document.createElement('strong');
  title.textContent = recipe.title;
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = `${recipe.servings} ${recipe.servings === 1 ? 'serving' : 'servings'}`;
  link.append(title, meta);

  if (recipe.tags.length > 0) {
    const tagRow = document.createElement('span');
    tagRow.className = 'tag-row';
    for (const name of recipe.tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.textContent = name;
      tagRow.append(chip);
    }
    link.append(tagRow);
  }
  item.append(link);
  return item;
}

// ---------- tags (F7) ----------

async function loadTags() {
  try {
    tags = await api('/tags');
    renderTags();
  } catch (error) {
    show(tagMessage, error.message, 'error');
  }
}

function renderTags() {
  const selected = tagSelect.value;
  const options = tags.map((tag) => {
    const option = document.createElement('option');
    option.value = tag.id;
    option.textContent = tag.name;
    return option;
  });
  const all = document.createElement('option');
  all.value = '';
  all.textContent = 'All tags';
  tagSelect.replaceChildren(all, ...options);
  tagSelect.value = tags.some((tag) => tag.id === selected) ? selected : '';

  tagList.replaceChildren(...tags.map((tag) => {
    const row = document.createElement('li');
    const name = document.createElement('input');
    name.value = tag.name;
    name.maxLength = 30;
    name.setAttribute('aria-label', `Rename tag ${tag.name}`);
    name.addEventListener('change', () => renameTag(tag, name));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button-quiet';
    remove.textContent = 'Delete';
    remove.setAttribute('aria-label', `Delete tag ${tag.name}`);
    remove.addEventListener('click', () => deleteTag(tag, remove));
    row.append(name, remove);
    return row;
  }));
}

async function renameTag(tag, input) {
  try {
    await api(`/tags/${encodeURIComponent(tag.id)}`, { method: 'PATCH', body: { name: input.value } });
    show(tagMessage, 'Tag renamed.', 'ok');
    await loadTags();
    await loadRecipes();
  } catch (error) {
    input.value = tag.name;
    show(tagMessage, error.message, 'error');
  }
}

async function deleteTag(tag, button) {
  // first click arms the button, second click deletes (no browser confirm box)
  if (button.dataset.armed !== 'yes') {
    button.dataset.armed = 'yes';
    button.textContent = 'Sure? Delete';
    return;
  }
  try {
    await api(`/tags/${encodeURIComponent(tag.id)}`, { method: 'DELETE' });
    show(tagMessage, `Tag "${tag.name}" deleted and removed from your recipes.`, 'ok');
    await loadTags();
    await loadRecipes();
  } catch (error) {
    show(tagMessage, error.message, 'error');
  }
}

document.querySelector('#tag-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.querySelector('#tag-name');
  try {
    await api('/tags', { method: 'POST', body: { name: input.value } });
    input.value = '';
    show(tagMessage, 'Tag added.', 'ok');
    await loadTags();
  } catch (error) {
    show(tagMessage, error.message, 'error');
  }
});

document.querySelector('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  page = 1;
  loadRecipes();
});
tagSelect.addEventListener('change', () => {
  page = 1;
  loadRecipes();
});
prevPage.addEventListener('click', () => {
  page = Math.max(1, page - 1);
  loadRecipes();
});
nextPage.addEventListener('click', () => {
  page += 1;
  loadRecipes();
});

requireLogin(() => {
  loadTags();
  loadRecipes();
});
