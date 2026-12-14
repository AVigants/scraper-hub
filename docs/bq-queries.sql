-- Grafana-ready queries for the ScraperHub BigQuery logger (dataset a-v-dev.scraperhub, EU).
-- Exam jobs (slice 06: a worker's self-test) are rows with lane = 'exam' and client = 'exam'; queries 1-3 leave them out, query 4 shows them as their own lane.
-- Every query filters on the partition column `ts`, so it reads only the days it shows.
-- In Grafana, swap the TIMESTAMP_SUB window for $__timeFilter(ts).

-- 1. Success rate per site per day (cached answers count: the caller got a result)
SELECT DATE(ts) AS day, site, COUNT(*) AS tickets, COUNTIF(outcome = 'ok') AS ok, SAFE_DIVIDE(COUNTIF(outcome = 'ok'), COUNT(*)) AS success_rate
FROM `a-v-dev.scraperhub.jobs`
WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY) AND lane != 'exam'
GROUP BY day, site
ORDER BY day, site;

-- 2. p50 / p95 of total_ms per worker (attempts that loaded the page)
SELECT worker, COUNT(*) AS attempts, APPROX_QUANTILES(total_ms, 100)[OFFSET(50)] AS p50_ms, APPROX_QUANTILES(total_ms, 100)[OFFSET(95)] AS p95_ms
FROM `a-v-dev.scraperhub.attempts`
WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY) AND lane != 'exam' AND total_ms IS NOT NULL
GROUP BY worker
ORDER BY worker;

-- 3. Blocks per exit IP x site
SELECT exit_ip, site, COUNT(*) AS blocks
FROM `a-v-dev.scraperhub.attempts`
WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY) AND lane != 'exam' AND outcome = 'blocked'
GROUP BY exit_ip, site
ORDER BY blocks DESC;

-- 4. Queue wait p95 per lane (ms from submit to the attempt's start)
SELECT lane, COUNT(*) AS attempts, APPROX_QUANTILES(queue_ms, 100)[OFFSET(95)] AS queue_p95_ms
FROM `a-v-dev.scraperhub.attempts`
WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY) AND queue_ms IS NOT NULL
GROUP BY lane
ORDER BY lane;
