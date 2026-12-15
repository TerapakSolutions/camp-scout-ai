import { render, screen } from '@testing-library/react'
import GeneratedAnswerPanel from './GeneratedAnswerPanel'
import RetrievalFilters from './RetrievalFilters'

/**
 * Prod, 2026-12-15: the owner asked a question, the answer arrived, and he could not tell where it
 * went: nothing said where an answer appears, and nothing brought it into view.
 */
describe('telling the user where the answer is', () => {
  const filters = (props = {}) => (
    <RetrievalFilters
      question="bear food storage"
      campgroundId=""
      documentType=""
      campgroundOptions={[]}
      documentTypes={[]}
      onQuestionChange={() => {}}
      onCampgroundChange={() => {}}
      onDocumentTypeChange={() => {}}
      onSubmit={() => {}}
      onGenerateAnswer={() => {}}
      {...props}
    />
  )

  it('says under the buttons where the answer will appear', () => {
    render(filters())

    expect(screen.getByText('Your answer appears just below this box.')).toBeInTheDocument()
  })

  describe('scrolling the answer into view', () => {
    let scrollIntoView
    beforeEach(() => {
      scrollIntoView = jest.fn()
      Element.prototype.scrollIntoView = scrollIntoView
    })
    afterEach(() => {
      delete Element.prototype.scrollIntoView
    })

    it('brings the answer panel into view once, when an answer starts', () => {
      const { rerender } = render(<GeneratedAnswerPanel status="loading" />)
      rerender(<GeneratedAnswerPanel status="streaming" answer="Store food." displayedAnswer="Store" />)
      rerender(<GeneratedAnswerPanel status="success" answer="Store food." displayedAnswer="Store food." />)

      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView.mock.instances[0]).toBe(screen.getByLabelText('Generated answer'))
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    })

    it('does it again for the next question', () => {
      const { rerender } = render(<GeneratedAnswerPanel status="loading" />)
      rerender(<GeneratedAnswerPanel status="success" answer="One." />)
      rerender(<GeneratedAnswerPanel status="loading" />)

      expect(scrollIntoView).toHaveBeenCalledTimes(2)
    })

    it('does not scroll while idle', () => {
      render(<GeneratedAnswerPanel status="idle" />)

      expect(scrollIntoView).not.toHaveBeenCalled()
    })
  })

  it('does not fail where scrolling is unavailable', () => {
    expect(Element.prototype.scrollIntoView).toBeUndefined()

    expect(() => render(<GeneratedAnswerPanel status="loading" />)).not.toThrow()
  })
})
