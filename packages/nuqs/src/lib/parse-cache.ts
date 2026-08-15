import { compareQuery } from './compare'
import { warn } from './debug'
import { safeParse } from './safe-parse'
import type { Query } from './search-params'

type ParseFunction = (query: string & Array<string>) => unknown

type ParseCacheEntry = [
  parse: ParseFunction,
  query: Query,
  value: unknown,
  // The error thrown by `parse`, when `value: null` stands for a failure
  // rather than a clean parse. Kept to re-surface the warning on cache hits
  // (the failure would otherwise only ever log once per session).
  error?: unknown
]

type ParseCacheBucket = {
  entry?: ParseCacheEntry
  // Changes only when a write publishes a new value identity. Overlay
  // snapshots include this so same-query writes still notify sibling hooks.
  version: number
  retained: number
}

// One entry per URL key: parsing the same raw query with the same parser yields
// one referentially stable value shared by all consumers of that key.
const parseCache = new Map<string, ParseCacheBucket>()

// Bounds inactive high-cardinality keys (e.g. `?row_<id>=`) across long-lived
// sessions. Active subscriptions are retained, so the cache can exceed this
// only when more than this many keys are simultaneously watched.
const maxParseCacheSize = 1000

function getParseCacheBucket(urlKey: string): ParseCacheBucket {
  let bucket = parseCache.get(urlKey)
  if (!bucket) {
    if (parseCache.size >= maxParseCacheSize) {
      for (const [key, candidate] of parseCache) {
        if (!candidate.retained) {
          parseCache.delete(key)
          break
        }
      }
    }
    bucket = { version: 0, retained: 0 }
    parseCache.set(urlKey, bucket)
  }
  return bucket
}

// The testing adapter clears the cache alongside the update queues,
// to isolate tests from each other.
export function clearParseCache(): void {
  for (const bucket of parseCache.values()) {
    bucket.entry = undefined
  }
}

export function retainParseCache(urlKey: string, delta: 1 | -1): void {
  const bucket = getParseCacheBucket(urlKey)
  bucket.retained += delta
  if (!bucket.retained && parseCache.size > maxParseCacheSize) {
    parseCache.delete(urlKey)
  }
}

export function cacheParsedValue<T>(
  urlKey: string,
  parse: (query: string & Array<string>) => T | null,
  query: string & Array<string>,
  value: T
): void {
  if (typeof window !== 'undefined') {
    const cached = parseCache.get(urlKey)?.entry
    if (
      cached &&
      cached[0] === parse &&
      compareQuery(cached[1], query) &&
      Object.is(cached[2], value)
    ) {
      return
    }
    const bucket = getParseCacheBucket(urlKey)
    bucket.entry = [parse, query, value]
    bucket.version++
  }
}

export function getParseCacheVersion(urlKey: string): number {
  return parseCache.get(urlKey)?.version ?? 0
}

export function parseWithCache<T>(
  urlKey: string,
  parse: (query: string & Array<string>) => T | null,
  query: string & Array<string>
): T | null {
  if (typeof window === 'undefined') {
    // A module-scoped cache on the server would be shared across requests.
    return safeParse(parse, query, urlKey)
  }
  const cached = parseCache.get(urlKey)?.entry
  if (cached?.[0] === parse && compareQuery(cached[1], query)) {
    if (cached[3] !== undefined) {
      warn(25, query, cached[3], urlKey)
    }
    return cached[2] as T | null
  }
  const entry: ParseCacheEntry = [parse, query, null]
  try {
    entry[2] = parse(query)
  } catch (error) {
    warn(25, query, error, urlKey)
    entry[3] = error
  }
  getParseCacheBucket(urlKey).entry = entry
  return entry[2] as T | null
}
