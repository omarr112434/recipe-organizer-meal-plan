// Small helper for calling the auth API from the pages.
// The pages are served from the same address as the API, so plain "/api/auth/..." works.

// Sends JSON, returns the JSON answer, or throws an Error with the API's own message.
async function authApi(path, body) {
  let response;
  try {
    response = await fetch(`/api/auth${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', // lets the browser keep the login cookie (step 1d)
      body: JSON.stringify(body)
    });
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

// Shows text safely: textContent never runs HTML, so nothing typed by a user can become a script.
function showText(element, text) {
  element.textContent = text || '';
}
