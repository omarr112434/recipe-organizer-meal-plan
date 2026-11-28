// Admin page: list / search users, change a role, delete a user.
// This page only SHOWS things. The backend checks "is this an admin?" on every request
// and answers 401 / 403 otherwise, so editing this file in the browser gives no extra power.

const body = document.querySelector('#users-body');
const message = document.querySelector('#message');
const pageInfo = document.querySelector('#page-info');
let page = 1;
let search = '';

function token() {
  try { return sessionStorage.getItem('authToken'); } catch { return null; }
}

async function adminApi(path, { method = 'GET', json } = {}) {
  const headers = { Authorization: `Bearer ${token()}` };
  if (json) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${window.API_ORIGIN || ''}/api/admin/users${path}`, {
    method, headers, body: json ? JSON.stringify(json) : undefined
  });
  if (window.showServedBy) window.showServedBy(response); // which copy answered (badge)
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) window.location.href = 'login.html';
    throw new Error(data.error ? data.error.message : 'Something went wrong.');
  }
  return data;
}

// Every value goes in with textContent: an email or name can never become HTML or a script.
function cell(text) {
  const td = document.createElement('td');
  td.textContent = text;
  return td;
}

function row(user) {
  const tr = document.createElement('tr');
  tr.append(
    cell(user.email),
    cell(user.display_name),
    cell(user.verified ? 'Yes' : 'No'),
    roleCell(user),
    cell(new Date(user.created_at).toLocaleDateString()),
    deleteCell(user)
  );
  return tr;
}

function roleCell(user) {
  const td = document.createElement('td');
  const select = document.createElement('select');
  for (const role of ['user', 'admin']) {
    const option = document.createElement('option');
    option.value = role;
    option.textContent = role;
    option.selected = user.role === role;
    select.append(option);
  }
  select.setAttribute('aria-label', `Role of ${user.email}`);
  select.addEventListener('change', async () => {
    try {
      await adminApi(`/${encodeURIComponent(user.id)}/role`, { method: 'PATCH', json: { role: select.value } });
      showText(message, `${user.email} is now ${select.value}.`);
    } catch (error) {
      select.value = user.role; // put it back
      showText(message, error.message);
    }
  });
  td.append(select);
  return td;
}

function deleteCell(user) {
  const td = document.createElement('td');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button-danger';
  button.textContent = 'Delete';
  button.addEventListener('click', async () => {
    if (!window.confirm(`Delete ${user.email}? This cannot be undone.`)) return;
    try {
      await adminApi(`/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
      showText(message, `${user.email} was deleted.`);
      load();
    } catch (error) {
      showText(message, error.message);
    }
  });
  td.append(button);
  return td;
}

function showText(element, text) {
  element.textContent = text || '';
}

async function load() {
  try {
    const params = new URLSearchParams({ page: String(page) });
    if (search) params.set('q', search);
    const data = await adminApi(`?${params}`);
    body.replaceChildren(...data.users.map(row));
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    showText(pageInfo, `Page ${data.page} of ${pages} (${data.total} users)`);
    document.querySelector('#prev-page').disabled = page <= 1;
    document.querySelector('#next-page').disabled = page >= pages;
  } catch (error) {
    body.replaceChildren();
    showText(message, error.message); // e.g. "You do not have permission to do this." for a normal user
  }
}

document.querySelector('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  search = document.querySelector('#search').value.trim();
  page = 1;
  showText(message, '');
  load();
});
document.querySelector('#prev-page').addEventListener('click', () => { page -= 1; load(); });
document.querySelector('#next-page').addEventListener('click', () => { page += 1; load(); });
document.querySelector('#logout-button').addEventListener('click', () => window.authLogout());

if (token()) {
  load();
} else {
  // a new tab: auth-refresh.js is getting a token and will reload the page
  showText(message, 'Checking your login...');
}
