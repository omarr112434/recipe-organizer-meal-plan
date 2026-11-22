// The page a friend sees: one shared recipe, read-only, no login.
// The link code is after "#" in the address (never sent to a server by the browser) and is sent to
// the API in the body of a POST, so it does not end up in any log. Text is shown with textContent only.
const message = document.querySelector('#message');
const CODE = /^[A-Za-z0-9_-]{43}$/;

function show(text, kind = '') {
  message.textContent = text;
  message.className = `message ${kind}`.trim();
}

function amountText(item) {
  if (item.quantity === null) return 'to taste';
  return item.unit && item.unit !== 'piece' ? `${item.quantity} ${item.unit}` : String(item.quantity);
}

function render(recipe) {
  document.title = `${recipe.title} | Shared recipe`;
  document.querySelector('#recipe-title').textContent = recipe.title;
  document.querySelector('#expires').textContent = `This link works until ${new Date(recipe.expiresAt).toLocaleString('en-GB', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'
  })}.`;
  document.querySelector('#servings').textContent = `For ${recipe.servings} ${recipe.servings === 1 ? 'person' : 'people'}`;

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
  document.querySelector('#recipe').hidden = false;
}

async function open() {
  const code = window.location.hash.slice(1);
  if (!CODE.test(code)) {
    show('This link is not complete. Ask for the link again.', 'error');
    return;
  }
  try {
    const response = await fetch(`${API_BASE_URL}/shared/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    });
    const data = await response.json().catch(() => null);
    if (response.ok) {
      render(data);
    } else if (response.status === 429) {
      show('Too many tries. Wait a minute and reload the page.', 'error');
    } else {
      show('This link does not work: it is wrong, has expired, or the owner stopped sharing.', 'error');
    }
  } catch {
    show('Cannot reach the recipe service right now. Try again in a moment.', 'error');
  }
}

open();
