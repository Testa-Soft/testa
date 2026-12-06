import { describe, expect, it } from 'vitest';
import { assertLocalPgUrl } from './helpers.js';

describe('assertLocalPgUrl', () => {
  it('accepts localhost and 127.0.0.1', () => {
    expect(() => assertLocalPgUrl('postgres://u:p@localhost:5432/db')).not.toThrow();
    expect(() =>
      assertLocalPgUrl('postgres://u:p@127.0.0.1:55492/db?sslmode=disable'),
    ).not.toThrow();
  });
  it('refuses any other host, and unparseable urls', () => {
    expect(() => assertLocalPgUrl('postgres://u:p@db.prod.example.com:5432/db')).toThrow(
      /localhost/,
    );
    expect(() => assertLocalPgUrl('postgres://u:p@localhost.evil.com/db')).toThrow(/localhost/);
    expect(() => assertLocalPgUrl('not a url')).toThrow(/MASTRA_TRIAL_PG_URL/);
  });
});
