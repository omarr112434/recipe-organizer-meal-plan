// Small helper for calling the auth API from the pages.
// API_ORIGIN (api-origin.js) is empty on localhost:8080 and the API's address on the S3 website.

// Sends JSON, returns the JSON answer, or throws an Error with the API's own message.
async function authApi(path, body) {
  let response;
  try {
    response = await fetch(`${window.API_ORIGIN || ''}/api/auth${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', // lets the browser keep the login cookie (step 1d)
      body: JSON.stringify(body)
    });
    if (window.showServedBy) window.showServedBy(response); // which copy answered (badge)
  } catch {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error && data.error.message ? data.error.message : 'Something went wrong.';
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return data;
}

// Saves the access token where Omar's pages read it (frontend/js/session.js: key "authToken"),
// so after logging in here the meal planner works without pasting anything.
// sessionStorage is cleared when the tab closes.
function saveAccessToken(token) {
  try {
    sessionStorage.setItem('authToken', token);
    sessionStorage.removeItem('profileInitials'); // a new login: the menu circle reloads the name
  } catch {
    // storage blocked (private mode): the user will have to log in again on reload
  }
}

// The round profile button on every page shows the user's initials. On the S3 website, Omar's and
// Shakib's pages may only call their own API (their CSP), so the initials are looked up HERE, once,
// right after logging in, and kept for this tab (auth-refresh.js shows them). Errors: the button shows "?".
async function saveInitials(token) {
  try {
    const response = await fetch(`${window.API_ORIGIN || ''}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) return;
    const { user } = await response.json();
    const words = String(user.displayName || '').trim().split(/\s+/).filter(Boolean);
    const initials = words.slice(0, 2).map((word) => [...word][0].toUpperCase()).join('');
    if (initials) sessionStorage.setItem('profileInitials', initials);
  } catch {
    // keep "?"
  }
}

// Shows text safely: textContent never runs HTML, so nothing typed by a user can become a script.
function showText(element, text) {
  element.textContent = text || '';
}
