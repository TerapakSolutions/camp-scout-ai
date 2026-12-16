import { render, screen } from '@testing-library/react'
import AnswerText from './AnswerText'
import GeneratedAnswerPanel from './GeneratedAnswerPanel'

/**
 * Prod, 2026-12-15: the model writes light markdown (`**bold**`, `* ` bullets) and the page showed
 * the asterisks as text. AnswerText renders bold and bullet lists as React elements (never raw HTML:
 * the model repeats text from scraped park pages) and leaves everything else as plain text.
 */
const ANSWER = [
  'Based on the provided records, only one campground is available: **Donner Memorial State Park Campground**.',
  '',
  'Here are a few key details about this campground:',
  '* **Campsites & Facilities:** the park offers 154 campsites [1].',
  '* **Vehicle Limits:** the maximum trailer length is 24 feet.',
  '',
  'Note: Official sources disagree about dogs allowed.',
].join('\n')

describe('AnswerText', () => {
  it('shows bold text without the asterisks', () => {
    const { container } = render(<AnswerText text={ANSWER} />)

    expect(container.textContent).not.toContain('**')
    expect(screen.getByText('Donner Memorial State Park Campground').tagName).toBe('STRONG')
  })

  it('turns "* " lines into a bulleted list', () => {
    render(<AnswerText text={ANSWER} />)

    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Campsites & Facilities: the park offers 154 campsites [1].')
    expect(items[0].querySelector('strong')).toHaveTextContent('Campsites & Facilities:')
  })

  it('also reads "- " lines as bullets', () => {
    render(<AnswerText text={'Options:\n- Upper Pines\n- Lower Pines'} />)

    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Upper Pines', 'Lower Pines'])
  })

  it('keeps citation markers and the closing note as plain text', () => {
    const { container } = render(<AnswerText text={ANSWER} />)

    expect(container.textContent).toContain('154 campsites [1].')
    expect(container.textContent).toContain('Note: Official sources disagree about dogs allowed.')
  })

  it('shows an unclosed ** (mid-stream) as plain text', () => {
    const { container } = render(<AnswerText text={'Only one: **Donner Mem'} />)

    expect(container.textContent).toBe('Only one: **Donner Mem')
    expect(container.querySelector('strong')).toBeNull()
  })

  it('never renders HTML from the text', () => {
    const { container } = render(<AnswerText text={'<img src=x onerror="alert(1)"> **<b>hi</b>**'} />)

    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">')
  })

  it('keeps paragraphs apart', () => {
    const { container } = render(<AnswerText text={'First paragraph.\n\nSecond paragraph.'} />)

    expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['First paragraph.', 'Second paragraph.'])
  })
})

describe('the answer panel on the Knowledge Retrieval page', () => {
  it('renders the answer through AnswerText', () => {
    const { container } = render(<GeneratedAnswerPanel status="success" answer={ANSWER} displayedAnswer={ANSWER} />)

    expect(container.textContent).not.toContain('**')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })
})
