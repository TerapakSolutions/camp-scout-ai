import React from 'react'

/**
 * Renders a generated answer. The model writes light markdown: `**bold**` and `* ` or `- ` bullet
 * lines. Those become <strong> and <ul><li>; everything else stays plain text. Built from React
 * elements only, never raw HTML, because the model repeats text from scraped park pages. An unclosed
 * `**` (mid-stream) stays as text.
 */
const BULLET = /^\s*[*-]\s+(.*)$/

function renderInline(line, keyPrefix) {
  const parts = []
  let rest = line
  let i = 0
  for (;;) {
    const open = rest.indexOf('**')
    if (open === -1) break
    const close = rest.indexOf('**', open + 2)
    if (close === -1 || close === open + 2) break
    if (open > 0) parts.push(rest.slice(0, open))
    parts.push(<strong key={`${keyPrefix}-b${i++}`}>{rest.slice(open + 2, close)}</strong>)
    rest = rest.slice(close + 2)
  }
  if (rest) parts.push(rest)
  return parts
}

/** Groups lines into blocks: a run of bullet lines is a list; other lines up to a blank line are a paragraph. */
function toBlocks(text) {
  const blocks = []
  let current = null
  for (const line of String(text ?? '').split('\n')) {
    const bullet = BULLET.exec(line)
    if (line.trim() === '') {
      current = null
    } else if (bullet) {
      if (!current || current.type !== 'list') {
        current = { type: 'list', items: [] }
        blocks.push(current)
      }
      current.items.push(bullet[1])
    } else {
      if (!current || current.type !== 'paragraph') {
        current = { type: 'paragraph', lines: [] }
        blocks.push(current)
      }
      current.lines.push(line)
    }
  }
  return blocks
}

export default function AnswerText({ text }) {
  const blocks = toBlocks(text)
  return (
    <div className="space-y-3 text-sm text-gray-800">
      {blocks.map((block, b) =>
        block.type === 'list' ? (
          <ul key={b} className="list-disc space-y-1 pl-5">
            {block.items.map((item, i) => (
              <li key={i}>{renderInline(item, `${b}-${i}`)}</li>
            ))}
          </ul>
        ) : (
          <p key={b} className="whitespace-pre-line">
            {renderInline(block.lines.join('\n'), `${b}`)}
          </p>
        ),
      )}
    </div>
  )
}
