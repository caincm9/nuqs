import React, { act, Suspense, useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { historyUpdateMarker } from './adapters/lib/patch-history'
import { createReactRouterBasedAdapter } from './adapters/lib/react-router'
import { parseAsString } from './parsers'
import { useQueryState } from './useQueryState'

// A react-router-like adapter with stubbed router hooks: external URL
// changes flow through nuqs' own patched-history sync (emitter +
// startTransition), like they would for a real <Link> navigation.
const { NuqsAdapter, useOptimisticSearchParams } =
  createReactRouterBasedAdapter({
    adapter: 'test-recovery',
    useNavigate: () => () => {},
    useSearchParams: (initial): [URLSearchParams, {}] => [initial, {}]
  })

const originalUrl = location.href

afterEach(() => {
  // Restore the URL without triggering the history sync
  history.replaceState(null, historyUpdateMarker, originalUrl)
})

function Value() {
  const [value] = useQueryState('test', parseAsString)
  return <div data-testid="value">{String(value)}</div>
}

// Suspends (on a promise that never resolves) whenever a render carries the
// post-navigation search params: every adoption attempt is discarded, like a
// navigation revealing content that isn't ready (#1501).
function SuspendOnIncomingParams({ hold }: { hold: Promise<never> }) {
  const searchParams = useOptimisticSearchParams()
  if (searchParams.get('test') === 'incoming') {
    throw hold
  }
  return null
}

// The poke state lives above the adapter so that each poke re-renders the
// whole tree, including the useQueryState hook owners: recovery paths only
// get a chance to run when the hook's component renders and commits.
function App({ hold }: { hold: Promise<never> }) {
  const [pokes, poke] = useState(0)
  return (
    <NuqsAdapter>
      <button onClick={() => poke(c => c + 1)}>Poke ({pokes})</button>
      <Value />
      <Suspense fallback={null}>
        <SuspendOnIncomingParams hold={hold} />
      </Suspense>
    </NuqsAdapter>
  )
}

describe('useQueryStates: post-commit recovery', () => {
  it('recovers state lost with a discarded render when the render-phase recovery is gated off by a pathname change', async () => {
    const hold = new Promise<never>(() => {})
    history.replaceState(null, historyUpdateMarker, '/page?test=old')
    const user = userEvent.setup()

    render(<App hold={hold} />)
    await expect.element(page.getByTestId('value')).toHaveTextContent('old')

    // External (non-nuqs) navigation changing the query: the adoption render
    // runs in a transition (nuqs' own history sync), advances the hook's
    // internal refs, then suspends and is discarded. The committed state
    // keeps the old value while the refs already hold the new one.
    await act(async () => {
      history.pushState(null, '', '/page?test=incoming')
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    await expect.element(page.getByTestId('value')).toHaveTextContent('old')

    // External shallow pathname-only change (same query: does not re-trigger
    // the history sync). The render-phase recovery is now gated off
    // (committedPathnameRef no longer matches location.pathname), and the
    // reconcile effect's dependencies never change in any committed render,
    // so without a post-commit backstop the hook stays desynced forever.
    await act(async () => {
      history.pushState(null, '', '/elsewhere?test=incoming')
    })

    // Unrelated re-renders commit; the recovery must land regardless.
    await user.click(page.getByRole('button', { name: /Poke/ }))
    await expect.element(page.getByTestId('value')).toHaveTextContent('incoming')

    // And it must settle (no update loops) across further commits.
    await user.click(page.getByRole('button', { name: /Poke/ }))
    await expect.element(page.getByTestId('value')).toHaveTextContent('incoming')
  })
})
