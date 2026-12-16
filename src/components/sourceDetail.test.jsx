import React from 'react'
import { render, screen } from '@testing-library/react'
import GeneratedAnswerPanel from './GeneratedAnswerPanel'

describe('a source with a detail line', () => {
  it('shows which campground the source is for, under its name', () => {
    render(
      <GeneratedAnswerPanel
        status="success"
        answer="Silver Lake West is highest."
        sources={[
          { sourceName: 'California State Parks', sourceUrl: 'https://www.parks.ca.gov/?page_id=503', authorityRank: 1 },
          { sourceName: 'Recreation.gov', sourceUrl: 'https://www.recreation.gov/camping/campgrounds/234039', authorityRank: 3, detail: 'Elevation: Manzanita Lake Campground (Lassen Volcanic NP)' },
          { sourceName: 'Recreation.gov', sourceUrl: 'https://www.recreation.gov/camping/campgrounds/232447', authorityRank: 3, detail: 'Elevation: Upper Pines Campground (Yosemite NP)' },
        ]}
      />,
    )
    expect(screen.getByText('Elevation: Manzanita Lake Campground (Lassen Volcanic NP)')).toBeInTheDocument()
    expect(screen.getByText('Elevation: Upper Pines Campground (Yosemite NP)')).toBeInTheDocument()
    expect(screen.getAllByText('View source')).toHaveLength(3)
  })
})
