import { MAX_REDACTED_CHARS, REDACTION_CUT_MARK, redactContactInfo } from './redactContact.js'

// A made-up SID, assembled here so secret scanning doesn't read it as a real one.
const FAKE_ACCOUNT_SID = `AC${'1234567890abcdef'.repeat(2)}`

describe('redactContactInfo', () => {
  it.each([
    [
      "The 'To' number +15551234567 is not a valid phone number.",
      "The 'To' number [phone] is not a valid phone number.",
    ],
    [
      "Permission to send an SMS has not been enabled for the region indicated by the 'To' number: +447700900123.",
      "Permission to send an SMS has not been enabled for the region indicated by the 'To' number: [phone].",
    ],
    ['Attempt to send to unsubscribed recipient (555) 123-4567', 'Attempt to send to unsubscribed recipient [phone]'],
    ['bad number 555-123-4567 here', 'bad number [phone] here'],
    [
      'You can only send testing emails to your own email address (owner@example.com). To send emails to other recipients, please verify a domain at resend.com/domains',
      'You can only send testing emails to your own email address ([email]). To send emails to other recipients, please verify a domain at resend.com/domains',
    ],
    ['Invalid `to` field: first.last+tag@mail.example.co.uk', 'Invalid `to` field: [email]'],
  ])('redacts %j', (input, expected) => {
    expect(redactContactInfo(input)).toBe(expected)
  })

  it.each([
    'Twilio request timed out after 10000ms',
    'HTTP 400',
    'see https://www.twilio.com/docs/errors/21211',
    'error 30034 on 2026-12-09',
    `Account ${FAKE_ACCOUNT_SID} not found`,
    'user identifier is not a valid user, group, or subscribed user key',
  ])('keeps %j unchanged', (input) => {
    expect(redactContactInfo(input)).toBe(input)
  })

  // A thrown error or a provider error can quote the request it was sending. Twilio's request is a
  // form body, so the number and any address in it are URL-encoded, and the plain patterns above
  // read straight past them.
  it.each([
    ['To=%2B15551112222&From=%2B15559990000&Body=hi', 'To=[phone]&From=[phone]&Body=hi'],
    ['to=%2b15551112222', 'to=[phone]'],
    ['To=%28555%29+111-2222&Body=x', 'To=[phone]&Body=x'],
    // A form body writes a space as `+`, with no `%` anywhere in the number.
    ['To=1+555+123+4567', 'To=[phone]'],
    ['To=555+123+4567&Body=hi', 'To=[phone]&Body=hi'],
    ['To=%28555%29%20111%2D2222', 'To=[phone]'],
    ['to=555%2D111%2D2222 failed', 'to=[phone] failed'],
    ['to me%40example.com failed', 'to [email] failed'],
    ['to=first.last%2Btag%40mail.example.co.uk&x=1', 'to=[email]&x=1'],
    ['reply_to=ME%40EXAMPLE.COM', 'reply_to=[email]'],
  ])('redacts the URL-encoded %j', (input, expected) => {
    expect(redactContactInfo(input)).toBe(expected)
  })

  // A provider that quotes a message body quotes prose, where the number follows a space. In a
  // form body that space is `%20` or `+`, so the character before the number is a digit or a `+`.
  it.each([
    ['Body=Call%20me%20at%20555%20111%202222', 'Body=Call%20me%20at%20[phone]'],
    ['Body=Call%20me%20at%20%2B1%20555%20111%202222', 'Body=Call%20me%20at%20[phone]'],
    ['Body=call%20%28555%29%20111%2D2222%20now', 'Body=call%20[phone]%20now'],
    ['Body=call%2015551112222', 'Body=call%20[phone]'],
    ['Body=text+me+at+555-111-2222', 'Body=text+me+at+[phone]'],
    ['Body=text+me+at+555+111+2222+today', 'Body=text+me+at+[phone]+today'],
    ['Body=text+me+at+%2B15551112222', 'Body=text+me+at+[phone]'],
    ['Body=text+me+at+555%2D111%2D2222', 'Body=text+me+at+[phone]'],
    ['reach a+15551112222 now', 'reach a+[phone] now'],
    // Only the spaces between the words are encoded; the number keeps its own separators. A form
    // encoder leaves `-` and `.` as they are, so this is the ordinary shape.
    ['Body=call%20555.111.2222', 'Body=call%20[phone]'],
    ['Body=call%20555-111-2222', 'Body=call%20[phone]'],
    ['Body=call%20555 111 2222', 'Body=call%20[phone]'],
    ['Body=call%20(555) 111-2222%20now', 'Body=call%20[phone]%20now'],
    ['Body=call%201-555-111-2222', 'Body=call%20[phone]'],
    ['Body=call%20+1 555 111 2222', 'Body=call%20[phone]'],
    // After an encoded line break, colon, comma or equals sign.
    ['Body=call%0A555-111-2222', 'Body=call%0A[phone]'],
    ['Body=call%0D%0A555.111.2222', 'Body=call%0D%0A[phone]'],
    ['Body=phone%3A555.111.2222', 'Body=phone%3A[phone]'],
    // The encoded space between the colon and the number goes with the number.
    ['Body=phone%3A%20555%20111%202222', 'Body=phone%3A[phone]'],
    ['Body=a%2C555-111-2222', 'Body=a%2C[phone]'],
    ['q=to%3D%2B15551112222', 'q=to%3D[phone]'],
  ])('redacts a number that follows an encoded space in %j', (input, expected) => {
    expect(redactContactInfo(input)).toBe(expected)
  })

  it.each([
    'Body=Site%20100%20on%202026-08-10',
    'Body=3+sites+open+on+2026-08-10+at+Upper+Pines',
    'ts 2026-12-14T10:00:00Z (12345)',
    'Body=Loop%20A%2C%20site%2012%2C%202%20nights',
    'Body=code%2021211%20after%2012000ms',
    'see%20https%3A%2F%2Fwww.recreation.gov%2Fcamping%2Fcampsites%2F10067346',
    'Body=sites%3A%2012%2C%2014%2C%2015%20on%202026-08-10',
    'Body=price%3A%2024.50%20x%203',
    'Body=at%2010%3A30%20on%2008-10',
  ])('keeps the encoded prose %j unchanged', (input) => {
    expect(redactContactInfo(input)).toBe(input)
  })

  // The words before an encoded address are not part of it.
  it.each([
    ['Reply%20to%20alice%40example.com', 'Reply%20to%20[email]'],
    ['Reply%20to%20alice%2Btag%40example.com%20today', 'Reply%20to%20[email]%20today'],
    ['to=a%40b.co&cc=jane.doe%40example.com', 'to=[email]&cc=[email]'],
    ['From%3Aalice%40example.com', 'From%3A[email]'],
  ])('keeps the words around an encoded address in %j', (input, expected) => {
    expect(redactContactInfo(input)).toBe(expected)
  })

  // A number with no separator between it and the word before it.
  it.each([
    ['To15551112222', 'To[phone]'],
    ['invalid To5551112222', 'invalid To[phone]'],
    ['number_15551112222 rejected', 'number_[phone] rejected'],
  ])('redacts a number glued to the word before it in %j', (input, expected) => {
    expect(redactContactInfo(input)).toBe(expected)
  })

  it.each([
    'GET https://api.twilio.com/2010-04-01/Accounts/x/Messages.json%3FPageSize%3D20',
    'sent at 2026-12-13T21%3A45%3A58Z',
    'Body=50%2Bopenings+at+Upper+Pines',
    'Body=3+sites+open+on+2026-08-10',
    'code=%2B1',
    // 7 real digits. The hex digits of each `%2D` are not part of the number.
    'ref=%2B12%2D345%2D67',
    'trace_12345678901234567890abc',
    'at%40work',
    `Account ${FAKE_ACCOUNT_SID} not found`,
    'request id 01M9RGDX07ZB8FP47JYSTQ79X9-lax',
    'sha256:5a82df60c862fd94ae8588db8faeed221e4d4cc88a799db82c1515e169b6f261',
    'HTTP 400 code 21211 after 12000ms',
  ])('still keeps %j unchanged', (input) => {
    expect(redactContactInfo(input)).toBe(input)
  })

  it('leaves no digits of an encoded number behind', () => {
    const out = redactContactInfo('To=%2B15551112222&To2=%28555%29+111-2222&e=me%40example.com')

    expect(out).not.toMatch(/555/)
    expect(out).not.toMatch(/example/)
  })

  // The patterns are slow on long hostile text, and this runs on the server's one thread.
  describe('very long text', () => {
    it('is cut before it is redacted, and says so', () => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS + 500))

      expect(out).toBe('x'.repeat(MAX_REDACTED_CHARS - 320) + REDACTION_CUT_MARK)
    })

    it('leaves text at the limit alone', () => {
      const text = 'y'.repeat(MAX_REDACTED_CHARS)

      expect(redactContactInfo(text)).toBe(text)
    })

    it('returns nothing from past the cut, so a number there cannot leak', () => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS) + ' To=%2B15551112222 me@example.com')

      expect(out).not.toMatch(/555/)
      expect(out).not.toMatch(/example/)
    })

    it.each([3, 6, 9, 12])('leaves no part of a number that the cut splits after %i characters', (kept) => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - kept - 1) + ' +15551112222 and more text')

      expect(out).not.toMatch(/\d/)
      expect(out.endsWith(REDACTION_CUT_MARK)).toBe(true)
    })

    // Anything a rule matches only when it is complete must not be left half-cut. An address cut
    // short of its `.tld` no longer matches the email rule.
    it.each([
      ['plain', 'jane.doe@example.com'],
      ['encoded', 'jane.doe%40example.com'],
    ])('leaves no part of a %s email address that the cut splits, wherever the cut lands', (_name, address) => {
      for (let kept = 1; kept < address.length; kept += 1) {
        const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - kept - 1) + ' ' + address + ' and more text')

        expect(out).toBe('x'.repeat(MAX_REDACTED_CHARS - kept - 1) + REDACTION_CUT_MARK)
      }
    })

    it('redacts an address that ends exactly at the cut', () => {
      const address = 'jane.doe@example.com'
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - address.length - 1) + ' ' + address + ' tail')

      expect(out).not.toMatch(/jane|example/)
    })

    it('leaves no part of a spaced number that the cut splits', () => {
      for (let kept = 1; kept < 14; kept += 1) {
        const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - kept - 1) + ' (555) 111-2222 and more')

        expect(out).not.toMatch(/\d/)
      }
    })

    it('drops the word that the cut lands inside, and nothing before it', () => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - 10) + ' send failed for the rest')

      expect(out.endsWith('x send' + REDACTION_CUT_MARK)).toBe(true)
    })

    it('keeps the words before the cut whole', () => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - 12) + ' send failed for the rest')

      expect(out.endsWith(' send failed' + REDACTION_CUT_MARK)).toBe(true)
    })

    it('drops at most the last 320 characters of one very long unbroken token', () => {
      const out = redactContactInfo('y'.repeat(MAX_REDACTED_CHARS + 100))

      expect(out).toBe('y'.repeat(MAX_REDACTED_CHARS - 320) + REDACTION_CUT_MARK)
    })

    it('leaves no part of an encoded number that the cut splits', () => {
      const out = redactContactInfo('x'.repeat(MAX_REDACTED_CHARS - 12) + ' To=%2B15551112222&Body=hi')

      expect(out).not.toMatch(/\d/)
    })

    it.each([
      ['escapes with no at sign', '%2Ba'.repeat(1000)],
      ['escapes then an at sign with no domain', '%2Ba'.repeat(990) + '%40'],
      ['encoded spaces and digits', '%201'.repeat(1000)],
      ['plus signs and digits', '+1'.repeat(2000)],
    ])('answers quickly for a full 4000 characters of %s', (_name, text) => {
      expect(text.length).toBeLessThanOrEqual(MAX_REDACTED_CHARS)
      const started = Date.now()
      redactContactInfo(text)

      expect(Date.now() - started).toBeLessThan(1_000)
    })

    it.each([
      ['encoded brackets', '%28555%29+'.repeat(16_000) + 'x'],
      ['encoded plus signs', '%2B'.repeat(16_000) + '1'],
      ['encoded at signs', 'a%40'.repeat(16_000)],
      ['digits', '5'.repeat(160_000) + 'x'],
    ])('answers quickly for 160 KB of %s', (_name, text) => {
      const started = Date.now()
      redactContactInfo(text)

      // Without the cut the slowest of these took 11 s. With it, tens of milliseconds.
      expect(Date.now() - started).toBeLessThan(2_000)
    })
  })
})
