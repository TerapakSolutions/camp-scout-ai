import React from 'react'
import { trackEvent } from '../analytics/events'
import { startGoogleSignIn, useAuth } from '../contexts/AuthContext'

/**
 * Inline "Sign in to …" prompt for public pages, shown in place of a feature
 * that needs a session (AI, watches, official photos, distance filter).
 *
 * @param {{ action: string, campgroundId?: string }} props  action: e.g. "see the AI summary".
 *   campgroundId: the campground the prompt is about, for analytics.
 */
export default function SignInPrompt({ action, campgroundId }) {
  const { hasServer, isAuthenticated } = useAuth()

  function signIn() {
    trackEvent('sign_in_click', { campgroundId, signedIn: isAuthenticated })
    startGoogleSignIn()
  }

  return (
    <p className="text-sm text-gray-600">
      {hasServer ? (
        <button
          type="button"
          onClick={signIn}
          className="font-medium text-green-700 underline hover:text-green-900"
        >
          Sign in to {action}
        </button>
      ) : (
        <a href="https://campscout.terapak.com" className="font-medium text-green-700 underline">
          Sign in to {action}
        </a>
      )}
      .
    </p>
  )
}
