// Keeps the user logged in on EVERY page (also Omar's planner and shopping list).
// Add it to a page with one line, BEFORE the page's own scripts:
//   <script src="/auth/js/auth-refresh.js"></script>
//
// How it works:
//  - the access token (sessionStorage "authToken", 15 min) is renewed 1 minute before it
//    expires, using the refresh-token cookie (httpOnly: this script can't read it, the
//    browser just sends it), so Omar's pages never see an expired token;
//  - a new tab has no access token yet: we ask for one, then reload once.
(function keepLoggedIn() {
  const TOKEN_KEY = 'authToken';
  const RENEW_BEFORE_SECONDS = 60;

  function readToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
  }
  function saveToken(token) {
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* storage blocked */ }
  }
  function clearToken() {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* nothing to clear */ }
  }

  // Seconds until the token expires (reads the "exp" claim; does NOT check the signature:
  // that is the server's job, this is only to know WHEN to renew).
  function secondsLeft(token) {
    try {
      const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return payload.exp - Date.now() / 1000;
    } catch {
      return 0;
    }
  }

  async function renew() {
    try {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: '{}'
      });
      if (!response.ok) {
        clearToken(); // session ended: the page will ask the user to log in
        return false;
      }
      const data = await response.json();
      saveToken(data.accessToken);
      schedule(data.accessToken);
      return true;
    } catch {
      return false; // offline: try again at the next timer / page load
    }
  }

  function schedule(token) {
    const wait = Math.max(5, secondsLeft(token) - RENEW_BEFORE_SECONDS);
    setTimeout(renew, wait * 1000);
  }

  const token = readToken();
  if (token && secondsLeft(token) > RENEW_BEFORE_SECONDS) {
    schedule(token);
  } else {
    // no token (new tab) or about to expire: get a new one. If the page loaded without a
    // token, reload so it starts logged in (at most once every 10 s: no endless reloads).
    const hadToken = Boolean(token);
    renew().then((ok) => {
      const lastReload = Number(sessionStorage.getItem('authReloadedAt') || 0);
      if (ok && !hadToken && Date.now() - lastReload > 10000) {
        sessionStorage.setItem('authReloadedAt', String(Date.now()));
        window.location.reload();
      }
    });
  }

  // This script ADDS the login links to the page (the pages don't hard-code them), so if the
  // auth service isn't there (e.g. the S3-only setup), no broken link appears at all.
  //  - the main menu (.app-nav) gets "Log in" or "Log out"
  //  - the "You are not logged in" box (#login-panel) gets "Log in or create an account"
  document.addEventListener('DOMContentLoaded', () => {
    const nav = document.querySelector('.app-nav');
    if (nav && !document.querySelector('#nav-account')) {
      const link = document.createElement('a');
      link.id = 'nav-account';
      if (readToken()) {
        link.href = '#';
        link.textContent = 'Log out';
        link.addEventListener('click', (event) => {
          event.preventDefault();
          window.authLogout();
        });
      } else {
        link.href = '/auth/login.html';
        link.textContent = 'Log in';
      }
      nav.append(link);
    }

    const panel = document.querySelector('#login-panel');
    if (panel && !panel.querySelector('.auth-links')) {
      const line = document.createElement('p');
      line.className = 'auth-links';
      const login = document.createElement('a');
      login.href = '/auth/login.html';
      login.textContent = 'Log in';
      const register = document.createElement('a');
      register.href = '/auth/register.html';
      register.textContent = 'create an account';
      line.append(login, ' or ', register, '.');
      panel.querySelector('h2').after(line);
    }
  });

  // For a "Log out" button: window.authLogout()
  window.authLogout = async function authLogout() {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: '{}'
      });
    } finally {
      clearToken();
      window.location.href = '/auth/login.html';
    }
  };
}());
