// Small helpers shared by the import page and the admin ingredients page.
// API_ORIGIN (api-origin.js) is empty on localhost:8080 and the API's address on the S3 website.

function readToken() {
  try { return sessionStorage.getItem('authToken'); } catch { return null; }
}

// Calls the API with the login token. Returns the JSON answer (null for 204),
// or throws an Error carrying the API's own message and status.
async function api(method, path, body) {
  const headers = { Authorization: `Bearer ${readToken()}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${window.API_ORIGIN || ''}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }
  if (window.showServedBy) window.showServedBy(response); // which copy answered (badge)
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) window.location.href = '/auth/login.html'; // session ended
    const error = new Error(data.error && data.error.message ? data.error.message : 'Something went wrong.');
    error.status = response.status;
    throw error;
  }
  return data;
}

// XSS: every value is put on the page with textContent, never innerHTML,
// so text from a website, a user or the API can never become HTML or a script.
function showText(element, text) {
  element.textContent = text || '';
}

// <tag class="...">text</tag>, built safely
function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// waits until the user stops typing for a moment (fewer search requests)
function debounce(work, ms = 250) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => work(...args), ms);
  };
}
