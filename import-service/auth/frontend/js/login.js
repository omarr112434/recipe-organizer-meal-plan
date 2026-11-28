// Login page: step 1 email + password -> (step 2 email code, unless this browser is trusted) -> done.

const passwordStep = document.querySelector('#password-step');
const codeStep = document.querySelector('#code-step');
const doneStep = document.querySelector('#done-step');
const loginForm = document.querySelector('#login-form');
const codeForm = document.querySelector('#code-form');
const resendButton = document.querySelector('#resend-button');

let mfaToken = ''; // short-lived proof that step 1 passed (memory only, 10 minutes)

function showStep(step) {
  for (const section of [passwordStep, codeStep, doneStep]) {
    section.hidden = section !== step;
  }
}

// The page the user wanted before logging in (?next=/planner.html). OPEN REDIRECT guard: only a
// path on THIS site is accepted ("/x", never "//evil.com", "/\evil.com" or "https://evil.com").
function nextPage() {
  const next = new URLSearchParams(window.location.search).get('next') || '';
  return /^\/(?![/\\])[A-Za-z0-9/_.-]*(\?[A-Za-z0-9=&%_.-]*)?$/.test(next) && !next.startsWith('/auth/login') ? next : null;
}

async function loggedIn(data) {
  saveAccessToken(data.accessToken);
  await saveInitials(data.accessToken);
  const next = nextPage();
  if (next) {
    window.location.replace(next);
    return;
  }
  showText(document.querySelector('#done-info'), `Welcome back, ${data.user.email}.`);
  // Only a shortcut: the admin page itself is protected by the backend (403 for non-admins).
  document.querySelector('#admin-link').hidden = data.user.role !== 'admin';
  showStep(doneStep);
}

function startResendCountdown(seconds = 60) {
  resendButton.disabled = true;
  let left = seconds;
  showText(resendButton, `Send a new code (${left}s)`);
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(timer);
      resendButton.disabled = false;
      showText(resendButton, 'Send a new code');
    } else {
      showText(resendButton, `Send a new code (${left}s)`);
    }
  }, 1000);
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = document.querySelector('#login-error');
  const form = new FormData(loginForm);
  const button = loginForm.querySelector('button');

  showText(errorBox, '');
  button.disabled = true;
  try {
    const data = await authApi('/login', { email: form.get('email'), password: form.get('password') });
    loginForm.reset(); // don't keep the password on the page
    if (data.accessToken) {
      loggedIn(data); // trusted device: no code needed
    } else {
      mfaToken = data.mfaToken;
      showText(document.querySelector('#code-info'), data.message);
      showStep(codeStep);
      startResendCountdown();
    }
  } catch (error) {
    showText(errorBox, error.message);
  } finally {
    button.disabled = false;
  }
});

codeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = document.querySelector('#code-error');
  const code = document.querySelector('#code').value.trim();

  if (!/^\d{6}$/.test(code)) {
    showText(errorBox, 'The code is 6 digits.');
    return;
  }

  showText(errorBox, '');
  try {
    const trustDevice = document.querySelector('#trust-device').checked;
    const data = await authApi('/login/verify', { mfaToken, code, trustDevice });
    mfaToken = '';
    loggedIn(data);
  } catch (error) {
    showText(errorBox, error.message);
    if (error.status === 401) showStep(passwordStep); // the 10-minute login step expired
  }
});

resendButton.addEventListener('click', async () => {
  const errorBox = document.querySelector('#code-error');
  try {
    const data = await authApi('/login/resend', { mfaToken });
    showText(errorBox, data.message);
    startResendCountdown();
  } catch (error) {
    showText(errorBox, error.message);
  }
});
