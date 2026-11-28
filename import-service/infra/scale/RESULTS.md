# Horizontal scaling: load balancer + 3 copies, measured with k6

Import & Ingredient service (Ahmed Bassem). Recorded 2026-11-24 on one laptop.

## What was built

**On Floci (the AWS design, created by hand with the AWS CLI):**
- VPC `10.0.0.0/16`, 3 subnets in 3 Availability Zones (`us-east-1a/b/c`, one copy per zone).
- Security groups:
  - load balancer: 443 and 80 open (80 only redirects to HTTPS);
  - app copies: 3001 open **only** to the load balancer's group.
- ACM certificate; Application Load Balancer with:
  - an HTTPS 443 listener (TLS 1.2/1.3 only);
  - path rules for this service's paths, everything else answered 404;
  - port 80 answering a 301 redirect to HTTPS.
- Target group `recipe-import-tg`, health check `GET /api/import-service/health` every 10 s (2 fails = out, 2 passes = in).
- ECS cluster `recipe-cluster`, task definition `recipe-import` (Fargate, 0.25 vCPU / 512 MB):
  - secrets injected from Secrets Manager;
  - logs to `/ecs/recipe-import`, kept 14 days.
- IAM:
  - execution role: pulls the image, writes logs, reads only our one secret;
  - task role: 4 item-level actions on our 2 DynamoDB tables, email only from our sender.
- Service `recipe-import-service`: 3 copies, no public IPs, registered in the target group.
- Auto scaling: min 2 (always a backup copy), max 4 (cost cap), target 50% CPU.

**On the PC (Floci only records ECS/ALB, so the traffic is real here):**
- 3 copies of `src/server.js` on ports 3101-3103, sharing state through DynamoDB on Floci (stateless copies).
- `lb.js` on 8081: round robin and health checks.
- `load-test.js` with k6: health check, ingredient search and normalize, 1 s pause per loop.

## Results

| Run | Users (peak) | Copies | p(95) | Average | Slowest | Failed |
|---|---|---|---|---|---|---|
| A | 60 | 1 | 20.66 ms | 8.41 ms | 1.41 s | 0% of 13,236 |
| B | 60 | 3 | **15.61 ms** | **6.86 ms** | **0.60 s** | 0% of 13,296 |
| C (copy 3102 killed at ~35 s) | 60 | 3 → 2 | 21.28 ms | 9.99 ms | 1.89 s | **0% of 13,161** |
| Stress | 100 | 1 | 31.88 ms | 13.61 ms | 0.76 s | 0% of 21,720 |
| Stress | 100 | 3 | **16.72 ms** | **7.20 ms** | 1.61 s | 0% of 22,146 |

**Load balancer log during Run C:**
```
[lb] copy-3102 is now UNHEALTHY (no answer)
[lb] copy-3102 is now HEALTHY        <- after the replacement copy started
```

## What the numbers show

- **3 copies kept the 100-user p(95) at about half of one copy's** (16.7 ms vs 31.9 ms): the work is shared, so no copy is swamped.
- **Failover works:** a copy was killed in the middle of a test and no request failed. The load balancer skipped it, then took it back once healthy.
- **Requests per second are about equal** in each pair: the test pauses 1 s per loop, so the request rate is set by the user count, not by the server.
- **Limit:** all copies share one laptop CPU, so the gain is smaller than on real AWS, where each copy has its own CPU.
- **Not load-tested on purpose:** login (protected by a strict rate limit and email codes) and Spoonacular imports (50 calls a day). During the test only, the per-address ingredient limit was raised (`INGREDIENTS_LIMIT=100000`) because k6 sends everything from one address.
- **Since then the limits are per user after login** (plus a per-address flood guard). k6 uses one user from one address, so a new run needs both raised: `INGREDIENTS_LIMIT=100000 INGREDIENTS_IP_LIMIT=100000`.

---

# Update 2026-11-28: the design now RUNS (3 containers behind the load balancer)

The service no longer runs as one Lambda behind API Gateway (both removed). `START.bat` starts:
- **`import-api-1/2/3`**: 3 copies of the service.
  - They have **no port on the PC** (like a private subnet) and run as the non-root `node` user.
  - Each reads its secrets from **Secrets Manager** at start.
  - Each sends its logs to CloudWatch `/ecs/recipe-import` (one stream per copy), where the metric filters and alarms read them.
- **`import-lb`**: the load balancer (`lb.js`).
  - Round robin and a health check every 3 s.
  - Refuses bodies over 1 MB; trusts only the address nginx writes.
- **nginx** sends `/auth`, `/api/auth`, `/api/admin`, `/import` and `/ingredients` to `import-lb`.

Same design as on real AWS: ECS service (3 tasks) behind the ALB, task role `recipe-ecs-task-role`.

## Crash test with the real containers (100 users, `docker kill` on copy 2 at about 40 s, restarted at about 70 s)

| Version | Requests | Failed | p(95) | Slowest |
|---|---|---|---|---|
| First run | 18,018 | 0 | 23.8 ms | **30.09 s** |
| After the fix below | 20,547 | **2 (0.01%)** | 73.6 ms | **0.95 s** |

**What the first run showed:**
- Requests already in progress on the killed copy got no error, only silence.
- They waited for the load balancer's 30 s timeout before being retried.

**The fix (`lb.js`):**
- When the health check finds a copy dead, its in-progress requests are stopped at once.
- A new connection that doesn't open within 2 s counts as a dead copy.
- **Read requests (GET/HEAD/OPTIONS), and requests that never reached the copy,** are retried once on another copy.
- **Requests that change data (POST/PATCH/DELETE)** get a quick 502 instead of a retry, because the dead copy may already have done them (no recipe saved twice). AWS's ALB uses the same rule.
- The 2 failed requests are exactly those: POSTs that were in progress on the killed copy.

**Load balancer log:**
```
[lb] import-api-2 failed: no answer
[lb] import-api-2 is now UNHEALTHY (no answer)
[lb] import-api-2 is now HEALTHY        <- after the copy was started again
```

**Rate limits across copies:** after the load test (run with raised limits), the normal limits counted
25,727 requests from the PC's address in one 15-minute window and answered 429. The counters live in
DynamoDB, so the per-address flood guard works whichever copy answers.
