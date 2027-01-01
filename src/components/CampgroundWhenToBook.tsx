import { Fragment } from 'react'
import type { BookingRule } from '../data/mergedCampgrounds'

interface CampgroundWhenToBookProps {
  campground: { whenToBook?: BookingRule }
}

const checkedDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' })

/**
 * Says when to book, in our words, with the official pages it comes from and the date we read them.
 * Renders nothing when no official page gives a rule.
 */
export default function CampgroundWhenToBook({ campground }: CampgroundWhenToBookProps) {
  const rule = campground.whenToBook
  if (!rule) return null

  const window = rule.window && `${rule.window}${rule.opensAt ? ` at ${rule.opensAt}` : ''}`
  const text = [window, rule.season]
    .filter((part): part is string => Boolean(part))
    .map((part) => (part.endsWith('.') ? part : `${part}.`))
    .join(' ')

  return (
    <div className="text-sm text-gray-700">
      <p>
        <span className="font-medium text-gray-900">When to book:</span> {text}
      </p>
      <p className="text-xs text-gray-500">
        {rule.sources.length > 1 ? 'Sources' : 'Source'}:{' '}
        {rule.sources.map(({ name, url }, index) => (
          <Fragment key={url}>
            {index > 0 && ', '}
            <a href={url} target="_blank" rel="noopener noreferrer" className="underline">
              {name}
            </a>
          </Fragment>
        ))}
        , checked {checkedDate.format(new Date(rule.checkedOn))}
      </p>
    </div>
  )
}
