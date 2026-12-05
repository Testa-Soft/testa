import { describe, expect, it } from 'vitest';
import { matchField } from '../../../../src/workflows/funnel-crawl/crawler/field-matcher.js';

describe('matchField', () => {
  describe('exact name match', () => {
    it('matches email by exact name', () => {
      const result = matchField({ name: 'email', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
      expect(result!.value).toBe('mbagdonas6@gmail.com');
      expect(result!.confidence).toBe(1.0);
    });

    it('matches first_name by exact name', () => {
      const result = matchField({ name: 'first_name', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('first_name');
      expect(result!.value).toBe('Jane');
    });

    it('matches with case-insensitive normalized name', () => {
      const result = matchField({ name: 'ZIP-code', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('zip_code');
      expect(result!.value).toBe('90210');
    });

    it('matches weight_lbs', () => {
      const result = matchField({ name: 'weight_lbs', placeholder: null, type: 'number' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('weight_lbs');
      expect(result!.value).toBe('180');
    });
  });

  describe('pattern match on name', () => {
    it('matches email-address via pattern', () => {
      const result = matchField({ name: 'email-address', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
      expect(result!.confidence).toBe(0.9);
    });

    it('matches firstName (camelCase) — normalizes to exact match', () => {
      const result = matchField({ name: 'firstName', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      // camelCase normalizes to "firstname" which is an exact key in TEST_DATA
      expect(result!.key).toBe('firstname');
      expect(result!.value).toBe('Jane');
      expect(result!.confidence).toBe(1.0);
    });

    it('matches telephone — normalizes to exact match', () => {
      const result = matchField({ name: 'telephone', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      // "telephone" is an exact key in TEST_DATA
      expect(result!.key).toBe('telephone');
      expect(result!.value).toBe('+15550123456');
      expect(result!.confidence).toBe(1.0);
    });

    it('matches user_email via pattern', () => {
      const result = matchField({ name: 'user_email', placeholder: null, type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
      expect(result!.confidence).toBe(0.9);
    });
  });

  describe('pattern match on placeholder', () => {
    it('matches via placeholder when name is missing', () => {
      const result = matchField({ name: null, placeholder: 'Enter your email', type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
      expect(result!.confidence).toBe(0.8);
    });

    it('matches phone via placeholder', () => {
      const result = matchField({ name: null, placeholder: 'Phone number', type: 'text' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('phone');
    });
  });

  describe('input type match', () => {
    it('matches email type', () => {
      const result = matchField({ name: null, placeholder: null, type: 'email' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
      expect(result!.confidence).toBe(0.7);
    });

    it('matches tel type', () => {
      const result = matchField({ name: null, placeholder: null, type: 'tel' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('phone');
    });

    it('matches password type', () => {
      const result = matchField({ name: null, placeholder: null, type: 'password' });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('password');
    });
  });

  describe('no match', () => {
    it('returns null for unrecognized field', () => {
      const result = matchField({
        name: 'foobar_xyz',
        placeholder: 'Something random',
        type: 'text',
      });
      expect(result).toBeNull();
    });

    it('returns null for empty field', () => {
      const result = matchField({ name: null, placeholder: null, type: null });
      expect(result).toBeNull();
    });
  });

  describe('label match', () => {
    it('matches via label when name and placeholder miss', () => {
      const result = matchField({
        name: 'field_123',
        placeholder: null,
        type: 'text',
        label: 'Your email address',
      });
      expect(result).not.toBeNull();
      expect(result!.key).toBe('email');
    });
  });
});
