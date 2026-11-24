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
