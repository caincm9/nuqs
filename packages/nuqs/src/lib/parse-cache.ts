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
  // Cache entry for the parser, query, value, and optional error.
  e?: ParseCacheEntry
  // Publication version for same-query writes with a new value identity.
  v?: number
  // Number of consumers that retain this URL key in the cache.
  r: number
}

// One entry per URL key: parsing the same raw query with the same parser yields
// one referentially stable value shared by all consumers of that key.
const parseCache = new Map<string, ParseCacheBucket>()

function getParseCacheBucket(urlKey: string): ParseCacheBucket {
  let bucket = parseCache.get(urlKey)
  if (!bucket) {
    if (parseCache.size >= 1e3) {
      for (const [key, candidate] of parseCache) {
        if (!candidate.r) {
          parseCache.delete(key)
          break
        }
      }
    }
    // Assign the new bucket while `set` stores the same value to save bytes.
    parseCache.set(urlKey, (bucket = { r: 0 }))
  }
  return bucket
}

// The testing adapter clears the cache alongside the update queues,
// to isolate tests from each other.
export function clearParseCache(): void {
  parseCache.forEach(bucket => (bucket.e = undefined))
}

export function retainParseCache(urlKey: string, delta: 1 | -1): void {
  const bucket = getParseCacheBucket(urlKey)
  if (!(bucket.r += delta) && parseCache.size > 1e3) {
    parseCache.delete(urlKey)
  }
}

export function getParseCacheVersion(urlKey: string): number | undefined {
  return parseCache.get(urlKey)?.v
}

export function parseWithCache<T>(
  urlKey: string,
  parse: (query: string & Array<string>) => T | null,
  query: string & Array<string>,
  value?: T
): T | null {
  if (typeof window === 'undefined') {
    // A module-scoped cache on the server would be shared across requests.
    return safeParse(parse, query, urlKey)
  }
  const cached = parseCache.get(urlKey)?.e
  if (value !== undefined) {
    if (
      cached?.[0] === parse &&
      compareQuery(cached[1], query) &&
      Object.is(cached[2], value)
    ) {
      return value
    }
    const bucket = getParseCacheBucket(urlKey)
    bucket.e = [parse, query, value]
    bucket.v = (bucket.v ?? -1) + 1
    return value
  }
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
  getParseCacheBucket(urlKey).e = entry
  return entry[2] as T | null
}
