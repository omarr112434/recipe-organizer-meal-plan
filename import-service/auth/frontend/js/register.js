// Register page: step 1 sign-up form -> step 2 email code -> step 3 done.
// The browser checks are only for convenience. The API checks everything again.

const registerStep = document.querySelector('#register-step');
const verifyStep = document.querySelector('#verify-step');
const doneStep = document.querySelector('#done-step');
const registerForm = document.querySelector('#register-form');
const verifyForm = document.querySelector('#verify-form');
const resendButton = document.querySelector('#resend-button');

let email = ''; // remembered between step 1 and step 2 (in memory only)

function showStep(step) {
  for (const section of [registerStep, verifyStep, doneStep]) {
    section.hidden = section !== step;
  }
}

// After a code is sent the button waits 60 s (the server refuses faster requests anyway).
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

registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = document.querySelector('#register-error');
  const form = new FormData(registerForm);
  const body = {
    displayName: form.get('displayName'),
    email: form.get('email'),
    password: form.get('password'),
    confirmPassword: form.get('confirmPassword')
  };

  if (body.password !== body.confirmPassword) {
    showText(errorBox, 'Passwords do not match.');
    return;
  }

  showText(errorBox, '');
  const button = registerForm.querySelector('button');
  button.disabled = true;
  try {
    const data = await authApi('/register', body);
    email = body.email.trim().toLowerCase();
    registerForm.reset(); // don't keep the password on the page
    showText(document.querySelector('#verify-info'), data.message);
    showStep(verifyStep);
    startResendCountdown();
  } catch (error) {
    showText(errorBox, error.message);
  } finally {
    button.disabled = false;
  }
});

verifyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = document.querySelector('#verify-error');
  const code = document.querySelector('#code').value.trim();

  if (!/^\d{6}$/.test(code)) {
    showText(errorBox, 'The code is 6 digits.');
    return;
  }

  showText(errorBox, '');
  try {
    // Right code = email verified AND logged in: save the token and go straight to the planner.
    const data = await authApi('/verify-email', { email, code });
    saveAccessToken(data.accessToken);
    await saveInitials(data.accessToken);
    showText(document.querySelector('#done-info'), `Welcome, ${data.user.email}! Opening your meal planner...`);
    showStep(doneStep);
    window.location.href = '/planner.html';
  } catch (error) {
    showText(errorBox, error.message);
  }
});

resendButton.addEventListener('click', async () => {
  const errorBox = document.querySelector('#verify-error');
  try {
    const data = await authApi('/resend-code', { email });
    showText(errorBox, data.message);
    startResendCountdown();
  } catch (error) {
    showText(errorBox, error.message);
  }
});
