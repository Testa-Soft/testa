import { describe, expect, it } from 'vitest';
import {
  generateAuditId,
  generateRoadmapId,
  idLooksLegacy,
  isAuditId,
  isRoadmapId,
} from '../../../src/cro/shared/audit-id.js';

describe('audit-id', () => {
  describe('generateAuditId', () => {
    it('matches the canonical format', () => {
      const id = generateAuditId();
      expect(id).toMatch(/^aud_[A-Za-z0-9]{12}$/);
      expect(isAuditId(id)).toBe(true);
    });

    it('generates unique IDs across calls', () => {
      const ids = new Set(Array.from({ length: 1000 }, () => generateAuditId()));
      expect(ids.size).toBe(1000);
    });
  });

  describe('generateRoadmapId', () => {
    it('derives from the audit ID and includes the sequence number', () => {
      const auditId = 'aud_abc123XYZdef';
      expect(generateRoadmapId(auditId, 1)).toBe('rmp_abc123XYZdef_1');
      expect(generateRoadmapId(auditId, 7)).toBe('rmp_abc123XYZdef_7');
    });

    it('rejects non-canonical audit IDs', () => {
      expect(() => generateRoadmapId('legacy123', 1)).toThrow();
      expect(() => generateRoadmapId('rmp_abc123XYZdef_1', 1)).toThrow();
      expect(() => generateRoadmapId('', 1)).toThrow();
    });

    it('rejects non-positive or non-integer sequences', () => {
      const auditId = 'aud_abc123XYZdef';
      expect(() => generateRoadmapId(auditId, 0)).toThrow();
      expect(() => generateRoadmapId(auditId, -1)).toThrow();
      expect(() => generateRoadmapId(auditId, 1.5)).toThrow();
    });
  });

  describe('isAuditId / isRoadmapId / idLooksLegacy', () => {
    it('identifies the canonical formats', () => {
      expect(isAuditId('aud_abc123XYZdef')).toBe(true);
      expect(isRoadmapId('rmp_abc123XYZdef_42')).toBe(true);
    });

    it('rejects malformed inputs', () => {
      expect(isAuditId('aud_short')).toBe(false);
      expect(isAuditId('aud_abc123XYZdef_extra')).toBe(false);
      expect(isAuditId('audit_abc123XYZdef')).toBe(false);
      expect(isRoadmapId('rmp_abc123XYZdef')).toBe(false); // missing sequence
      expect(isRoadmapId('rmp_abc123XYZdef_')).toBe(false);
    });

    it('flags legacy IDs as neither audit nor roadmap', () => {
      // 24-char base36 — old generateId() output shape
      const legacy = '9ab32c4d3e8f7a6b5c4d3e2f';
      expect(isAuditId(legacy)).toBe(false);
      expect(isRoadmapId(legacy)).toBe(false);
      expect(idLooksLegacy(legacy)).toBe(true);
    });

    it('does not flag canonical IDs as legacy', () => {
      expect(idLooksLegacy(generateAuditId())).toBe(false);
      expect(idLooksLegacy('rmp_abc123XYZdef_1')).toBe(false);
    });

    it('treats the empty string as not-legacy (no-op for callers)', () => {
      expect(idLooksLegacy('')).toBe(false);
    });
  });
});
