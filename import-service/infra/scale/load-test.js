// k6 load test for the Import & Ingredient service, through the load balancer.
//   k6 run -e TOKEN=<login token> infra/scale/load-test.js
//
// VU = virtual user: one simulated person running this script in a loop.
// About 2 minutes: ramp up to 30 users, hold, spike to 60, ramp down.
// Each loop: health check, ingredient search, and normalizing 10 recipe lines (the CPU-heavy part).
// It never calls Spoonacular (the free plan has only 50 calls a day).
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8081';
const TOKEN = __ENV.TOKEN;
const servedBy = new Counter('served_by');
// the busiest moment (default 60 users); a bigger test: k6 run -e PEAK=100 ...
const PEAK = Number(__ENV.PEAK) || 60;

export const options = {
  stages: [
    { duration: '20s', target: Math.round(PEAK / 2) },
    { duration: '40s', target: Math.round(PEAK / 2) },
    { duration: '20s', target: PEAK },
    { duration: '30s', target: PEAK },
    { duration: '10s', target: 0 }
  ],
  thresholds: {
    http_req_duration: ['p(95)<500'],   // 95% of requests faster than 0.5 s
    http_req_failed: ['rate<0.05']      // fewer than 5% failures
  }
};

const SEARCHES = ['egg', 'onion', 'flour', 'butter', 'chicken', 'milk', 'sugar', 'tomato'];
const LINES = ['2 cups flour', '1 cup sugar', '3 large eggs, beaten', '1/2 cup unsalted butter, melted',
  '1 tsp salt', '2 1/3 cups mashed overripe bananas', '1 pound skinless, boneless chicken breast halves - cubed',
  '1 cup chopped onion', '2 cloves garlic, minced', '1 cup milk'];

function record(res) {
  servedBy.add(1, { copy: res.headers['X-Served-By'] || 'unknown' });
}

export default function () {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } };

  let res = http.get(`${BASE}/api/import-service/health`);
  record(res);
  check(res, { 'health 200': (r) => r.status === 200 });

  res = http.get(`${BASE}/api/ingredients?search=${SEARCHES[__ITER % SEARCHES.length]}`, auth);
  record(res);
  check(res, { 'search 200': (r) => r.status === 200 });

  res = http.post(`${BASE}/api/ingredients/normalize`, JSON.stringify({ lines: LINES }), auth);
  record(res);
  check(res, { 'normalize 200': (r) => r.status === 200 });

  sleep(1);
}
