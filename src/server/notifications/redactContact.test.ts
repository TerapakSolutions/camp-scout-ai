import { redactContactInfo } from './redactContact.js'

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
})
