// One recipe: scaled to another number of servings by the API (F4), and deleted with a
// two-click confirmation (F5, which also takes it out of the meal plans).
const recipeId = new URLSearchParams(window.location.search).get('id') || '';
const view = document.querySelector('#recipe');
const message = document.querySelector('#message');
const servingsInput = document.querySelector('#servings');
const deleteButton = document.querySelector('#delete');

function show(text, kind = '') {
  message.textContent = text;
  message.className = `message ${kind}`.trim();
}

function amountText(item) {
  if (item.quantity === null) return 'to taste';
  return item.unit && item.unit !== 'piece' ? `${item.quantity} ${item.unit}` : String(item.quantity);
}

function render(recipe) {
  document.title = `${recipe.title} | Recipe Organizer`;
  document.querySelector('#recipe-title').textContent = recipe.title;
  document.querySelector('#edit-link').href = `recipe-form.html?id=${encodeURIComponent(recipe.id)}`;
  servingsInput.value = String(recipe.servings);
  document.querySelector('#scaled-note').textContent = recipe.scaled ? `(the recipe is for ${recipe.baseServings})` : '';

  const tags = document.querySelector('#tags');
  tags.replaceChildren(...recipe.tags.map((tag) => {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.textContent = tag.name;
    return chip;
  }));

  const photo = document.querySelector('#photo');
  photo.hidden = !recipe.imageUrl;
  if (recipe.imageUrl) photo.src = recipe.imageUrl;

  document.querySelector('#ingredients').replaceChildren(...recipe.ingredients.map((item) => {
    const row = document.createElement('li');
    const amount = document.createElement('span');
    amount.className = 'item-amount';
    amount.textContent = amountText(item);
    const name = document.createElement('span');
    name.textContent = item.name;
    row.append(amount, ' ', name);
    return row;
  }));

  document.querySelector('#steps').replaceChildren(...recipe.steps.map((step) => {
    const row = document.createElement('li');
    row.textContent = step;
    return row;
  }));

  document.querySelector('#notes-section').hidden = !recipe.notes;
  document.querySelector('#notes').textContent = recipe.notes;

  // only https links are ever saved (the API and the database both check)
  const source = document.querySelector('#source');
  // only https links (the API and the database check this too; never a javascript: link)
  const safeSource = typeof recipe.sourceUrl === 'string' && recipe.sourceUrl.startsWith('https://');
  source.hidden = !safeSource;
  if (safeSource) {
    const link = document.querySelector('#source-link');
    link.href = recipe.sourceUrl;
    link.textContent = new URL(recipe.sourceUrl).hostname;
  }
  view.hidden = false;
}

async function load(servings) {
  try {
    const query = servings ? `?servings=${encodeURIComponent(servings)}` : '';
    render(await api(`/recipes/${encodeURIComponent(recipeId)}${query}`));
    if (new URLSearchParams(window.location.search).get('photo') === 'location-removed' && !servings) {
      show('Privacy: your photo contained the GPS position where it was taken. We removed it, so nobody can see where it was taken.', 'ok');
    } else {
      show('');
    }
  } catch (error) {
    if (error.status === 404) {
      view.hidden = true;
      show('This recipe does not exist (or is not yours).', 'error');
    } else {
      show(error.message, 'error');
    }
  }
}

document.querySelector('#servings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  load(servingsInput.value.trim());
});

deleteButton.addEventListener('click', async () => {
  if (deleteButton.dataset.armed !== 'yes') {
    deleteButton.dataset.armed = 'yes';
    deleteButton.textContent = 'Sure? Delete for good';
    return;
  }
  try {
    const result = await api(`/recipes/${encodeURIComponent(recipeId)}`, { method: 'DELETE' });
    view.hidden = true;
    const plans = result.removedFromPlans;
    show(plans > 0
      ? `Recipe deleted. Removed from ${plans} planned ${plans === 1 ? 'meal' : 'meals'}.`
      : 'Recipe deleted.', 'ok');
  } catch (error) {
    show(error.message, 'error');
  }
});

// ---------- share links ----------
const shareList = document.querySelector('#share-list');
const shareMessage = document.querySelector('#share-message');
const newLink = document.querySelector('#new-link');
const newLinkUrl = document.querySelector('#new-link-url');

function showShare(text, kind = '') {
  shareMessage.textContent = text;
  shareMessage.className = `message ${kind}`.trim();
}

const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function loadShares() {
  try {
    const shares = await api(`/recipes/${encodeURIComponent(recipeId)}/shares`);
    shareList.replaceChildren(...shares.map((share) => {
      const row = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = `Link made ${when(share.createdAt)} · works until ${when(share.expiresAt)} · opened ${share.viewCount} ${share.viewCount === 1 ? 'time' : 'times'}`;
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'button-quiet';
      stop.textContent = 'Stop sharing';
      stop.addEventListener('click', () => stopShare(share, stop));
      row.append(text, stop);
      return row;
    }));
  } catch (error) {
    showShare(error.message, 'error');
  }
}

async function stopShare(share, button) {
  if (button.dataset.armed !== 'yes') {
    button.dataset.armed = 'yes';
    button.textContent = 'Sure? Stop it';
    return;
  }
  try {
    await api(`/recipes/${encodeURIComponent(recipeId)}/shares/${encodeURIComponent(share.id)}`, { method: 'DELETE' });
    showShare('Link stopped: it does not work any more.', 'ok');
    newLink.hidden = true;
    await loadShares();
  } catch (error) {
    showShare(error.message, 'error');
  }
}

document.querySelector('#share-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const hours = Number(document.querySelector('#share-hours').value);
    const made = await api(`/recipes/${encodeURIComponent(recipeId)}/shares`, { method: 'POST', body: { hours } });
    // the code goes after "#": browsers never send that part to a server or in a Referer header
    newLinkUrl.value = new URL(`shared.html#${made.code}`, window.location.href).href;
    newLink.hidden = false;
    newLinkUrl.select();
    showShare(`Link made. It works until ${when(made.expiresAt)}.`, 'ok');
    await loadShares();
  } catch (error) {
    showShare(error.message, 'error');
  }
});

document.querySelector('#copy-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(newLinkUrl.value);
  } catch {
    newLinkUrl.select();
    document.execCommand('copy'); // older browsers
  }
  showShare('Copied. Send it to whoever should see this recipe.', 'ok');
});

requireLogin(() => {
  load();
  loadShares();
});
