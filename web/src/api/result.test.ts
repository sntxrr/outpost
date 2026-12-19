import { describe, expect, it } from 'vitest';
import {
  APIError,
  checkResponse,
  isAPIError,
  parseProblemDetails,
  requireData,
} from '@outpost/api-client';

describe('RFC 9457 error helpers', () => {
  it('allows ok responses and returns data from requireData', () => {
    const response = new Response('{}', { status: 200 });
    expect(() => checkResponse({ response })).not.toThrow();
    expect(requireData({ response, data: { id: 'itm_1' } })).toEqual({ id: 'itm_1' });
  });

  it('throws when requireData receives an ok response with undefined data', () => {
    const response = new Response(null, { status: 204 });
    expect(() => requireData({ response, data: undefined })).toThrow('Outpost returned an empty response.');
  });

  it('maps known Outpost error codes to user-facing messages and keeps problem metadata', () => {
    const response = new Response(null, { status: 403 });
    const problem = {
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      code: 'step_up_required',
      detail: 'Fresh verification needed.',
      request_id: 'req_123',
      contact_id: 'cnt_42',
    };

    try {
      checkResponse({ response, error: problem });
      expect.unreachable('expected checkResponse to throw');
    } catch (err) {
      expect(isAPIError(err)).toBe(true);
      expect(err).toBeInstanceOf(APIError);
      const apiErr = err as APIError;
      expect(apiErr.name).toBe('APIError');
      expect(apiErr.status).toBe(403);
      expect(apiErr.code).toBe('step_up_required');
      expect(apiErr.message).toBe('Verify your identity to continue.');
      expect(apiErr.contactID).toBe('cnt_42');
      expect(apiErr.problem).toEqual(problem);
    }
  });

  it('falls back to detail, then title, then default message for unknown codes', () => {
    const r1 = new Response(null, { status: 412 });
    expect(() =>
      checkResponse({
        response: r1,
        error: { code: 'version_conflict', detail: 'Note was updated elsewhere.', current_etag: '"v2"' },
      }),
    ).toThrowError(expect.objectContaining({
      status: 412,
      code: 'version_conflict',
      message: 'Note was updated elsewhere.',
      problem: { code: 'version_conflict', detail: 'Note was updated elsewhere.', current_etag: '"v2"' },
    }));

    const r2 = new Response(null, { status: 500 });
    expect(() => checkResponse({ response: r2, error: { title: 'Internal Server Error' } })).toThrowError(
      expect.objectContaining({
        status: 500,
        code: '',
        message: 'Internal Server Error',
      }),
    );

    const r3 = new Response(null, { status: 502 });
    expect(() => checkResponse({ response: r3, error: 'upstream text' })).toThrowError(
      expect.objectContaining({
        status: 502,
        code: '',
        message: 'The request failed. Try again.',
        problem: undefined,
      }),
    );
  });

  it('formats 429 rate-limited errors with and without retry_after_seconds', () => {
    const r1 = new Response(null, { status: 429 });
    expect(() => checkResponse({ response: r1, error: { retry_after_seconds: 30 } })).toThrowError(
      expect.objectContaining({
        status: 429,
        code: 'rate_limited',
        message: 'Too many attempts. Try again in 30 seconds.',
      }),
    );

    const r2 = new Response(null, { status: 429 });
    expect(() => checkResponse({ response: r2, error: {} })).toThrowError(
      expect.objectContaining({
        status: 429,
        code: 'rate_limited',
        message: 'Too many attempts. Wait and try again.',
      }),
    );
  });

  it('parses ProblemDetails objects and ignores non-object errors', () => {
    expect(parseProblemDetails(null)).toBeUndefined();
    expect(parseProblemDetails(undefined)).toBeUndefined();
    expect(parseProblemDetails('plain text')).toBeUndefined();
    expect(parseProblemDetails(['array'])).toBeUndefined();
    expect(
      parseProblemDetails({
        code: 'validation_failed',
        detail: 'Invalid field',
        errors: [{ location: 'body.email', message: 'must be valid', code: 'invalid' }],
      }),
    ).toEqual({
      code: 'validation_failed',
      detail: 'Invalid field',
      errors: [{ location: 'body.email', message: 'must be valid', code: 'invalid' }],
    });
  });
});
