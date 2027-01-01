import { campgrounds } from './campgrounds'
import { isValidCampground } from './campgroundSchema'

describe('whenToBook schema', () => {
  const bare = { ...campgrounds[0] }
  delete bare.whenToBook
  const proof = { sources: [{ name: 'California State Parks', url: 'https://www.parks.ca.gov/reservations' }], checkedOn: '2026-12-31' }
  const rule = { window: 'Book up to six months ahead', ...proof }
  const withRule = (whenToBook) => isValidCampground({ ...bare, whenToBook })

  it('is optional', () => {
    expect(isValidCampground(bare)).toBe(true)
  })

  it.each([
    ['a window', rule],
    ['a window with an opening time', { ...rule, opensAt: '8 a.m. Pacific' }],
    ['a season alone', { season: 'First come, first served', ...proof }],
  ])('accepts %s', (_name, value) => {
    expect(withRule(value)).toBe(true)
  })

  it.each([
    ['null', null],
    ['no window and no season', proof],
    ['an opening time with no window', { ...proof, season: 'First come, first served', opensAt: '8 a.m.' }],
    ['a blank window', { ...rule, window: ' ' }],
    ['no sources', { ...rule, sources: undefined }],
    ['an empty list of sources', { ...rule, sources: [] }],
    ['a source with no name', { ...rule, sources: [{ url: proof.sources[0].url }] }],
    ['a source that is not https', { ...rule, sources: [{ name: 'A', url: 'http://a.example/' }] }],
    ['no date checked', { ...rule, checkedOn: undefined }],
    ['a date in another format', { ...rule, checkedOn: '12/31/2026' }],
    ['a month that does not exist', { ...rule, checkedOn: '2026-13-31' }],
    ['a day that does not exist', { ...rule, checkedOn: '2026-02-30' }],
    ['the same source twice', { ...rule, sources: [proof.sources[0], proof.sources[0]] }],
  ])('rejects %s', (_name, value) => {
    expect(withRule(value)).toBe(false)
  })
})
