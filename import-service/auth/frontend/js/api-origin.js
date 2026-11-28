// Where the Auth / Import API is, for every page of this service. Loaded FIRST on each page.
//   ''  = the same address as the page (START.bat: nginx on localhost:8080 serves pages AND API)
// The S3 website (infra/deploy/deploy-web.sh) gets a copy of this file with the API's full address,
// because a bucket can only serve files: the pages there must call the API on its own address.
// Nothing here is secret: every visitor can read this file.
window.API_ORIGIN = window.API_ORIGIN || '';

// "SERVED BY" BADGE (like the instance badge in Lab 8). The load balancer (infra/scale/lb.js) adds
// "X-Served-By: import-api-N" to every answer of this service, naming the copy that answered. The
// small badge in the bottom corner shows it, so the round robin is visible: reload or click around
// and it changes import-api-1 -> 2 -> 3. It only shows text from our own load balancer (textContent).
window.showServedBy = function showServedBy(response) {
  const copy = response && response.headers ? response.headers.get('X-Served-By') : null;
  if (!copy) return;
  const draw = () => {
    let badge = document.querySelector('#served-by');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'served-by';
      badge.setAttribute('role', 'status');
      badge.title = 'Which copy of the service answered the last request (round robin by the load balancer)';
      Object.assign(badge.style, {
        position: 'fixed', right: '12px', bottom: '12px', zIndex: '1000', padding: '6px 12px',
        borderRadius: '999px', background: '#1e3a2b', color: '#ffffff', font: '600 13px system-ui, sans-serif',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.25)', opacity: '0.92'
      });
      document.body.append(badge);
    }
    badge.textContent = `Served by ${copy}`;
  };
  if (document.body) draw();
  else document.addEventListener('DOMContentLoaded', draw, { once: true });
};

// Every page of this service asks once on load, so the badge is there straight away.
fetch(`${window.API_ORIGIN}/api/import-service/health`).then(window.showServedBy).catch(() => { /* no badge */ });
