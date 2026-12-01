"""Measure API latency percentiles against a running server.

    python scripts/bench_api.py http://localhost:8000
    python scripts/bench_api.py https://your-api.onrender.com --n 400 --token <jwt> --org <org-id>

Prints p50 / p95 / p99 and the cache hit ratio (from the X-Cache header) for
the discovery endpoints, and for the organizer dashboard when a token is given.

What the numbers mean depends on what you point it at:

  * Against scripts/dev_fake_server.py the database is in memory, so this
    measures the API's own cost (routing, serialisation, cache lookups) with
    no network and no database latency. It shows that a cached read is cheap
    in the API; it does NOT predict production latency.
  * Against a deployment it measures what a client sees, including the
    network round trip to wherever the API is hosted. Run it from the region
    your users are in to get a number that means something.

The first request of each endpoint is reported separately: it is the cold
(cache miss) case. The rest are warm.
"""
import argparse
import statistics
import time
from concurrent.futures import ThreadPoolExecutor

import httpx


def pct(values, p):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * p / 100))]


def run(client, url, headers, n, workers):
    first = time.perf_counter()
    r = client.get(url, headers=headers)
    cold_ms = (time.perf_counter() - first) * 1000
    if r.status_code != 200:
        return None, f"HTTP {r.status_code}"

    def one(_):
        t = time.perf_counter()
        resp = client.get(url, headers=headers)
        return (time.perf_counter() - t) * 1000, resp.headers.get("x-cache"), resp.status_code

    with ThreadPoolExecutor(workers) as pool:
        results = list(pool.map(one, range(n)))
    times = [t for t, _, _ in results]
    hits = sum(1 for _, c, _ in results if c == "HIT")
    errors = sum(1 for _, _, s in results if s != 200)
    return {
        "cold": cold_ms, "p50": statistics.median(times), "p95": pct(times, 95), "p99": pct(times, 99),
        "max": max(times), "hits": hits, "n": n, "errors": errors, "cacheable": any(c for _, c, _ in results),
    }, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("base")
    ap.add_argument("--n", type=int, default=300)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--token")
    ap.add_argument("--org")
    ap.add_argument("--event")
    args = ap.parse_args()

    targets = [
        ("GET /events/feed (trending)", "/events/feed?sort=trending&limit=24", None),
        ("GET /events/feed (soonest)", "/events/feed?sort=date&limit=24", None),
        ("GET /events/feed?q=hack (search)", "/events/feed?q=hack", None),
        ("GET /events/suggest?q=hac", "/events/suggest?q=hac", None),
    ]
    with httpx.Client(base_url=args.base, timeout=30) as probe:
        if args.event is None:
            items = probe.get("/events/feed?limit=1").json().get("items", [])
            args.event = items[0]["id"] if items else None
    if args.event:
        targets.append(("GET /events/{id}", f"/events/{args.event}", None))
    if args.token and args.org:
        auth = {"Authorization": f"Bearer {args.token}"}
        targets.append(("GET /org-groups/{id}/dashboard", f"/org-groups/{args.org}/dashboard", auth))

    print(f"{args.base}   {args.n} requests each, {args.workers} concurrent\n")
    print(f"{'endpoint':<36}{'cold':>9}{'p50':>8}{'p95':>8}{'p99':>8}{'max':>8}   cache")
    with httpx.Client(base_url=args.base, timeout=30) as client:
        for label, url, headers in targets:
            stats, err = run(client, url, headers, args.n, args.workers)
            if err:
                print(f"{label:<36}  skipped ({err})")
                continue
            cache = f"{stats['hits'] / stats['n']:.0%} hit" if stats["cacheable"] else "n/a"
            print(f"{label:<36}{stats['cold']:>7.1f}ms{stats['p50']:>6.1f}ms{stats['p95']:>6.1f}ms{stats['p99']:>6.1f}ms{stats['max']:>6.1f}ms   {cache}"
                  + (f"   ({stats['errors']} errors)" if stats["errors"] else ""))


if __name__ == "__main__":
    main()
