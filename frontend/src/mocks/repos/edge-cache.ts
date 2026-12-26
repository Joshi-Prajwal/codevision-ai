import type { Finding, Repo, RepoFile } from "../../lib/types";
import { ago } from "../ago.ts";

// Own repo · Go. In-memory TTL cache with a background janitor.

export const repo: Repo = {
  id: "repo_cache",
  owner: "mkowalski",
  name: "edge-cache",
  fullName: "mkowalski/edge-cache",
  url: "https://github.com/mkowalski/edge-cache",
  source: "own",
  description: "Small in-memory TTL cache used by the storefront edge workers.",
  language: "Go",
  defaultBranch: "main",
  branches: ["main"],
  commit: "c91e5aa",
  stars: 3,
  sizeKb: 96,
  isPrivate: false,
  updatedAt: ago(60 * 24 * 8),
  addedAt: ago(60 * 24 * 40),
};

export const files: RepoFile[] = [
  {
    path: "cache/cache.go",
    language: "go",
    content: `package cache

import (
	"sync"
	"time"
)

type entry struct {
	value     []byte
	expiresAt time.Time
}

type Cache struct {
	mu    sync.RWMutex
	items map[string]entry
	hits  int
}

func New() *Cache {
	return &Cache{items: make(map[string]entry)}
}

func (c *Cache) Get(key string) ([]byte, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	e, ok := c.items[key]
	if !ok || time.Now().After(e.expiresAt) {
		return nil, false
	}
	c.hits++
	return e.value, true
}

func (c *Cache) Set(key string, value []byte, ttl time.Duration) {
	c.mu.Lock()
	c.items[key] = entry{value: value, expiresAt: time.Now().Add(ttl)}
	c.mu.Unlock()
}

// StartJanitor evicts expired entries every interval.
func (c *Cache) StartJanitor(interval time.Duration) {
	go func() {
		for range time.Tick(interval) {
			now := time.Now()
			for k, e := range c.items {
				if now.After(e.expiresAt) {
					delete(c.items, k)
				}
			}
		}
	}()
}
`,
  },
  {
    path: "cache/cache_test.go",
    language: "go",
    content: `package cache

import (
	"testing"
	"time"
)

func TestConcurrentAccess(t *testing.T) {
	c := New()
	c.StartJanitor(time.Millisecond)
	for i := 0; i < 1000; i++ {
		c.Set("k", []byte("v"), time.Millisecond)
		c.Get("k")
	}
}
`,
  },
  {
    path: "go.mod",
    language: "plaintext",
    content: `module github.com/mkowalski/edge-cache

go 1.23
`,
  },
];

export const findings: Finding[] = [
  {
    id: "f_cache_janitor",
    repoId: repo.id,
    engine: "review",
    category: "thread-safety",
    severity: "high",
    evidence: "validated",
    status: "open",
    title: "Data race: janitor mutates map without lock",
    message: "The janitor goroutine ranges over and deletes from items while Get/Set hold the mutex.",
    filePath: "cache/cache.go",
    anchor: `for k, e := range c.items {`,
    ruleId: "go.race.unguarded-map",
    explanation: {
      what: "The background goroutine reads and deletes map entries without taking c.mu.",
      why: "Go maps are not safe for concurrent use; Set writes under the lock while the janitor does not.",
      impact: "`fatal error: concurrent map iteration and map write` crashes the process under load.",
      howToFix: "Take the write lock around the eviction loop.",
    },
    fix: {
      id: "fix_cache_janitor",
      findingId: "f_cache_janitor",
      filePath: "cache/cache.go",
      summary: "Hold the write lock while evicting",
      before: `			now := time.Now()
			for k, e := range c.items {
				if now.After(e.expiresAt) {
					delete(c.items, k)
				}
			}`,
      after: `			now := time.Now()
			c.mu.Lock()
			for k, e := range c.items {
				if now.After(e.expiresAt) {
					delete(c.items, k)
				}
			}
			c.mu.Unlock()`,
      status: "proposed",
    },
    validation: {
      kind: "tests",
      status: "passed",
      sandboxId: "sbx-c40e",
      steps: [
        { id: "s1", label: "Build in sandbox", status: "passed" },
        { id: "s2", label: "go test -race ./cache", status: "passed", log: "WARNING: DATA RACE reproduced" },
      ],
      artifact: `$ go test -race ./cache
WARNING: DATA RACE
Write at cache.go (StartJanitor.func1) · Previous write at cache.go (Set)
FAIL`,
    },
  },
  {
    id: "f_cache_hits",
    repoId: repo.id,
    engine: "review",
    category: "thread-safety",
    severity: "medium",
    evidence: "ai",
    status: "open",
    title: "Counter written under a read lock",
    message: "c.hits++ runs while only RLock is held; concurrent readers race on it.",
    filePath: "cache/cache.go",
    anchor: `	c.hits++`,
    explanation: {
      what: "Multiple goroutines can hold RLock at once, and each increments hits.",
      why: "A read lock does not serialise writes.",
      impact: "Lost increments and a race-detector failure; metrics are wrong.",
      howToFix: "Make hits an atomic.Int64, or increment it under the write lock.",
    },
  },
  {
    id: "f_cache_tick",
    repoId: repo.id,
    engine: "review",
    category: "maintainability",
    severity: "low",
    evidence: "deterministic",
    status: "open",
    title: "time.Tick ticker can never be stopped",
    message: "The janitor has no stop signal and leaks its ticker.",
    filePath: "cache/cache.go",
    anchor: `for range time.Tick(interval) {`,
    ruleId: "go.time-tick-leak",
    explanation: {
      what: "time.Tick creates a ticker that cannot be stopped.",
      why: "There is no way to shut down the janitor goroutine.",
      impact: "Leaked goroutines in tests and in short-lived caches.",
      howToFix: "Use time.NewTicker with a stop channel or context.",
    },
  },
];
