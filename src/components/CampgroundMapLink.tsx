import { FiExternalLink, FiMap } from 'react-icons/fi'

interface CampgroundMapLinkProps {
  campground: { mapUrl?: string; mapSourceName?: string; mapKind?: 'park' }
}

/**
 * Links to the park operator's own map. We link to it and never copy it. Renders nothing when the
 * campground has no official map. A map of the whole park, with no campsites on it, says "Park map".
 */
export default function CampgroundMapLink({ campground }: CampgroundMapLinkProps) {
  const { mapUrl, mapSourceName, mapKind } = campground
  if (!mapUrl) return null

  return (
    <a
      href={mapUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center justify-center gap-2 rounded-lg border border-green-700 px-4 py-2 text-sm font-medium text-green-700 hover:bg-green-50"
    >
      <FiMap size={14} />
      <span>
        {mapKind === 'park' ? 'Park map' : 'Campground map'}{' '}
        <span className="font-normal text-gray-600">({mapSourceName})</span>
      </span>
      <FiExternalLink size={14} />
    </a>
  )
}
