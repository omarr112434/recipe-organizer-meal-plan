// Profile page: shows the logged-in user's own name and email (from GET /api/auth/me).
// Everything is written with textContent, so a name like "<script>" is only ever shown as text.
(function profilePage() {
  const $ = (selector) => document.querySelector(selector);

  function readToken() {
    try { return sessionStorage.getItem('authToken'); } catch { return null; }
  }

  // "Ahmed Bassem" -> "AB", "sara" -> "S"
  function initials(name) {
    const words = name.trim().split(/\s+/).filter(Boolean);
    return words.slice(0, 2).map((word) => [...word][0].toUpperCase()).join('') || '?';
  }

  async function start() {
    const token = readToken();
    if (!token) return; // auth-refresh.js gets a token and reloads, or the user is sent to log in
    try {
      const response = await fetch(`${window.API_ORIGIN || ''}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
      if (window.showServedBy) window.showServedBy(response); // which copy answered (badge)
      if (response.status === 401) {
        window.location.href = '/auth/login.html';
        return;
      }
      if (!response.ok) throw new Error('Your profile could not be loaded. Please try again.');
      const { user } = await response.json();
      $('#avatar').textContent = initials(user.displayName);
      $('#name').textContent = user.displayName;
      $('#email').textContent = user.email;
      $('#role').hidden = user.role !== 'admin';
    } catch (error) {
      $('#message').textContent = error.message;
    }
  }

  $('#logout-button').addEventListener('click', () => window.authLogout());
  start();
}());
