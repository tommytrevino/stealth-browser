import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubText, scrubValue } from '../src/sentry-scrub.js';

describe('Sentry scrubbing', () => {
  test('filters proxy credentials, bearer tokens, and named secrets', () => {
    const extras = ['super-secret-token', 'proxy-user', 'proxy-pass'];
    assert.equal(
      scrubText('proxy http://proxy-user:proxy-pass@host:1 token super-secret-token', extras),
      'proxy http://[Filtered]:[Filtered]@host:1 token [Filtered]'
    );
    assert.equal(scrubText('Authorization Bearer abc.def-ghi', extras), 'Authorization Bearer [Filtered]');
    assert.deepEqual(scrubValue({ authorization: 'Bearer abc', url: 'https://www.zillow.com/x' }, extras), {
      authorization: '[Filtered]',
      url: 'https://www.zillow.com/x',
    });
  });
});
