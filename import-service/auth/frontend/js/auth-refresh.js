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
  // '' on localhost:8080; the API's full address on the S3 website (see api-origin.js)
  const API = window.API_ORIGIN || '';
  const TOKEN_KEY = 'authToken';
  const RENEW_BEFORE_SECONDS = 60;

  function readToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
  }
  function saveToken(token) {
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* storage blocked */ }
  }
  function clearToken() {
    try {
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem('profileInitials');
    } catch { /* nothing to clear */ }
  }

  // Seconds until the token expires (reads the "exp" claim; does NOT check the signature:
  // that is the server's job, this is only to know WHEN to renew).
  function readClaims(token) {
    try {
      return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    } catch {
      return {};
    }
  }
  function secondsLeft(token) {
    const { exp } = readClaims(token);
    return typeof exp === 'number' ? exp - Date.now() / 1000 : 0;
  }
  // only to decide which menu links to show; the server checks the real role
  function tokenRole(token) {
    return readClaims(token).role;
  }

  async function renew() {
    try {
      const response = await fetch(`${API}/api/auth/refresh`, {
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
      } else if (!ok && !hadToken) {
        whenReady(sendToLogin);
      }
    });
  }

  function whenReady(work) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', work);
    else work();
  }

  // A page needs a login if it has the "You are not logged in" box (Omar's and Shakib's pages) or
  // <body data-requires-login> (the import, admin and profile pages). Home and shared recipes don't.
  function needsLogin() {
    return Boolean(document.querySelector('#login-panel, [data-requires-login]'));
  }

  // Not logged in on a page that needs a login: go to the login page, which brings the user back
  // here afterwards. replace() = the logged-out page is not kept in the Back history.
  function sendToLogin() {
    if (!needsLogin()) return;
    const here = window.location.pathname + window.location.search;
    window.location.replace(`/auth/login.html?next=${encodeURIComponent(here)}`);
  }

  // BACK BUTTON AFTER LOGOUT: browsers keep recent pages in memory (back/forward cache) and show them
  // again EXACTLY as they were, without reloading, so a logged-out user (or the next person at a
  // shared computer) would see the old recipes, lists or admin data. When a page comes back from
  // that cache and the user is no longer logged in, it is thrown away: login page, or a fresh copy.
  const loggedInAtLoad = Boolean(readToken());
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || !loggedInAtLoad || readToken()) return;
    if (needsLogin()) sendToLogin();
    else window.location.reload(); // a public page: show it again in its logged-out form
  });

  // LOGOUT IN ONE TAB = LOGOUT IN EVERY TAB of this site (each tab keeps its own token, so without
  // this, another open tab could keep using the app for up to 15 minutes after "Log out").
  const authChannel = 'BroadcastChannel' in window ? new BroadcastChannel('recipe-organizer-auth') : null;
  if (authChannel) {
    authChannel.onmessage = (event) => {
      if (event.data !== 'logout' || !readToken()) return;
      clearToken();
      if (needsLogin()) sendToLogin();
      else window.location.reload();
    };
  }

  // The round profile button at the end of the menu: the user's initials, links to their profile.
  // Styled here (element.style is allowed by the pages' CSP) so Omar's and Shakib's CSS stay untouched.
  // The initials come from GET /api/auth/me and are kept for this tab, so the menu doesn't flicker.
  function profileCircle() {
    const circle = document.createElement('a');
    circle.id = 'nav-profile';
    circle.href = '/auth/profile.html';
    circle.title = 'My profile';
    circle.setAttribute('aria-label', 'My profile');
    Object.assign(circle.style, {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      width: '2.4rem', height: '2.4rem', padding: '0', borderRadius: '50%',
      background: '#f2a541', color: '#1e3a2b', fontWeight: '700', textDecoration: 'none',
      border: '2px solid rgba(255, 255, 255, 0.85)', flex: '0 0 auto'
    });
    let saved = null;
    try { saved = sessionStorage.getItem('profileInitials'); } catch { /* storage blocked */ }
    circle.textContent = saved || '?';
    if (!saved) {
      fetch(`${API}/api/auth/me`, { headers: { Authorization: `Bearer ${readToken()}` } })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (!data || !data.user) return;
          const words = data.user.displayName.trim().split(/\s+/).filter(Boolean);
          const initials = words.slice(0, 2).map((word) => [...word][0].toUpperCase()).join('') || '?';
          circle.textContent = initials; // textContent: a name is only ever shown as text
          try { sessionStorage.setItem('profileInitials', initials); } catch { /* storage blocked */ }
        })
        .catch(() => { /* keep "?" */ });
    }
    return circle;
  }

  // This script ADDS the login links to the page (the pages don't hard-code them), so if the
  // auth service isn't there (e.g. the S3-only setup), no broken link appears at all.
  //  - the main menu (.app-nav) gets "Log in" or "Log out"
  //  - the "You are not logged in" box (#login-panel) gets "Log in or create an account"
  //  - logged in: "Import recipe"; admins also get "Ingredients". (Only shortcuts: the backend
  //    refuses non-admins with 403 whatever the menu shows.)
  document.addEventListener('DOMContentLoaded', () => {
    const nav = document.querySelector('.app-nav');
    if (nav && readToken() && !document.querySelector('#nav-import')) {
      const importLink = document.createElement('a');
      importLink.id = 'nav-import';
      importLink.href = '/import/import.html';
      importLink.textContent = 'Import recipe';
      nav.append(importLink);
      if (tokenRole(readToken()) === 'admin') {
        const adminLink = document.createElement('a');
        adminLink.href = '/ingredients/admin-ingredients.html';
        adminLink.textContent = 'Ingredients';
        nav.append(adminLink);
      }
    }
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
    if (nav && readToken() && !document.querySelector('#nav-profile')) nav.append(profileCircle());
    // "Log in or create an account" text on a page is only for visitors who are NOT logged in
    if (readToken()) document.querySelectorAll('[data-logged-out-only]').forEach((element) => { element.hidden = true; });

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
      await fetch(`${API}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: '{}'
      });
    } finally {
      clearToken();
      try { sessionStorage.removeItem('profileInitials'); } catch { /* nothing to clear */ }
      if (authChannel) authChannel.postMessage('logout'); // the other open tabs log out too
      window.location.replace('/auth/login.html'); // the logged-in page is not kept in Back history
    }
  };
}());
