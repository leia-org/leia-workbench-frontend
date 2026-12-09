import { describe, expect, test } from 'vitest';
import { dataUsageObservation } from '../../src/lib/dataUsage';

const withConsent = (consentStatus: string | null, extra: Record<string, unknown> = {}, required = true) => ({
  isTest: false,
  finishedAt: null,
  dataUsage: {
    config: { dataUsageConsentRequired: required, dataUsageConsentMessage: 'May we?', conversationAutomatedRemoval: false },
    consentStatus,
    decidedAt: null,
    automatedRemovalApplied: false,
  },
  ...extra,
});

describe('dataUsageObservation — what the consent lets the student views record', () => {
  test('only an accepted consent lets the clipboard and the page be watched', () => {
    expect(dataUsageObservation(withConsent('accepted'))).toEqual({ pending: false, observe: true });
    expect(dataUsageObservation(withConsent('declined'))).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation(withConsent('not_required'))).toEqual({ pending: false, observe: false });
  });

  test('an unanswered consent holds everything back', () => {
    expect(dataUsageObservation(withConsent('pending'))).toEqual({ pending: true, observe: false });
    expect(dataUsageObservation(withConsent(null))).toEqual({ pending: true, observe: false });
  });

  test('an activity that asks for no consent is never observed', () => {
    expect(dataUsageObservation(withConsent('accepted', {}, false))).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation(withConsent('pending', {}, false))).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation({ isTest: false, finishedAt: null })).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation({ isTest: false, finishedAt: null, dataUsage: null })).toEqual({
      pending: false,
      observe: false,
    });
  });

  test('a finished session no longer waits for the consent', () => {
    expect(dataUsageObservation(withConsent('pending', { finishedAt: '2026-11-26T10:30:00Z' }))).toEqual({
      pending: false,
      observe: false,
    });
  });

  test('a test session is neither held back nor observed', () => {
    expect(dataUsageObservation(withConsent('pending', { isTest: true }))).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation(withConsent('accepted', { isTest: true }))).toEqual({ pending: false, observe: false });
  });

  test('no session yet: nothing pending, nothing observed', () => {
    expect(dataUsageObservation(null)).toEqual({ pending: false, observe: false });
    expect(dataUsageObservation(undefined)).toEqual({ pending: false, observe: false });
  });
});
